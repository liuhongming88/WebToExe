//! 插件管理系统：扫描 / 安装 / 启停 `%APPDATA%/WebToExeLhm/plugins/` 下的插件。
//!
//! 三个 IPC 命令：
//!   - `get_plugins`      扫描 plugins/ 子目录，读取各 plugin.json，返回 `Vec<PluginInfo>`
//!   - `install_plugin_zip` 解压 zip 安装插件（**防 Zip Slip**，见下）
//!   - `toggle_plugin`    修改指定插件的 enabled 状态（写回 plugin.json，保留全部字段）
//!
//! ## 安全红线（install_plugin_zip）
//!   1. 只允许把文件解压到 `plugins/` 目录内——拒绝含 `..` / 绝对路径 / Windows 盘符的 zip entry；
//!   2. 拒绝符号链接 entry（防 symlink 逃逸）；
//!   3. 解压后必须存在 plugin.json：没有则清理已解压文件并报错。
//!
//! 核心逻辑（`scan_plugins` / `install_zip_to` / `toggle_plugin_in`）不持有 AppHandle，
//! 以 `base: &Path`（即 plugins 根目录）注入，便于单元测试在临时目录验证。

use crate::error::AppError;
use crate::plugin_runtime::{CallPluginParams, CallPluginResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::AppHandle;

/// 插件根目录：`%APPDATA%/WebToExeLhm/plugins`。
pub fn plugins_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("plugins")
}

// ---------------------------------------------------------------------------
// 内置插件（编译期打包，随应用分发）
// ---------------------------------------------------------------------------
//
// 覆盖 plugin.json 的五种生态场景：
//   - provider-web-rpa（runtime="builtin"）：网页 RPA 白嫖通道，真正执行由宿主 RPA 分支驱动
//   - provider-ollama（runtime="node"）：连接本机 Ollama，纯 HTTP 数据交互（零系统命令）
//   - provider-stress-test（runtime="node"）：熔断验证专用，故意忙等/OOM 且不返回终态
//   - linter-win32（runtime="node"）：代码 Linter，拦截缺失圆角
//   - skill-gourmet-ui（runtime="none"）：纯文本 Markdown 技能包（entry=prompt.md）
// 首次启动（ensure_builtin_plugins）把各插件清单与入口种子到插件目录；
// 种子幂等且支持版本/内容感知刷新（见 seed_one_builtin）。

/// 单个内置插件的编译期打包内容。
struct BuiltinPlugin {
    id: &'static str,
    manifest: &'static str,
    /// 入口文件名（index.mjs / prompt.md），按插件实际 entry 配置
    entry_name: &'static str,
    entry: &'static str,
}

/// 内置插件清单：编译期 include_str! 打包，随应用分发。
const BUILTIN_PLUGINS: &[BuiltinPlugin] = &[
    BuiltinPlugin {
        id: "provider-web-rpa",
        manifest: include_str!("../../plugins/provider-web-rpa/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/provider-web-rpa/index.mjs"),
    },
    BuiltinPlugin {
        id: "provider-ollama",
        manifest: include_str!("../../plugins/provider-ollama/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/provider-ollama/index.mjs"),
    },
    BuiltinPlugin {
        id: "provider-stress-test",
        manifest: include_str!("../../plugins/provider-stress-test/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/provider-stress-test/index.mjs"),
    },
    BuiltinPlugin {
        id: "linter-win32",
        manifest: include_str!("../../plugins/linter-win32/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/linter-win32/index.mjs"),
    },
    BuiltinPlugin {
        id: "skill-gourmet-ui",
        manifest: include_str!("../../plugins/skill-gourmet-ui/plugin.json"),
        entry_name: "prompt.md",
        entry: include_str!("../../plugins/skill-gourmet-ui/prompt.md"),
    },
    BuiltinPlugin {
        id: "toolchain-minimal",
        manifest: include_str!("../../plugins/toolchain-minimal/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/toolchain-minimal/index.mjs"),
    },
    BuiltinPlugin {
        id: "web-tool-toolknit",
        manifest: include_str!("../../plugins/web-tool-toolknit/plugin.json"),
        entry_name: "index.mjs",
        entry: include_str!("../../plugins/web-tool-toolknit/index.mjs"),
    },
];

/// 首次启动把内置插件种子到插件目录（幂等 + 版本/内容感知刷新）。
/// 失败不阻断启动：插件中心少一个内置项而已。
pub fn ensure_builtin_plugins() {
    seed_builtin_to(&plugins_dir());
}

/// 把全部内置插件种子到指定根目录（测试可注入临时目录；生产传 plugins_dir）。
fn seed_builtin_to(base: &Path) {
    for bp in BUILTIN_PLUGINS {
        seed_one_builtin(base, bp);
    }
}

/// 种子单个内置插件。
///
/// 决策矩阵：
///   - 目录不存在 → 全新安装（写清单 + 入口 + 安装回执）；
///   - 已存在但**内置版本 > 本地版本** 或 **声明性内容（清单/入口，排除 enabled）有变化**
///     → 强制覆盖刷新，**保留用户 enabled 启停状态**；
///   - 否则跳过（幂等）。
///
/// **平台托管语义（已知取舍，勿当 bug）**：内置插件目录（`BUILTIN_PLUGINS` 对应的
/// `<plugins>/<id>/`）视为**平台托管资产**——用户对内置插件清单/入口的**手动修改不保留**，
/// 下次启动若与内置内容不一致会被覆盖回打包版本。这与「`plugins/` 是用户可编辑目录」的直觉
/// 有张力，但有意为之：内置插件是随应用分发的受信代码，改坏会造成安全/稳定性问题；用户若需
/// 自定义，应**复制一份**改成独立插件（改 id）或走 `install_plugin_zip` 安装升级包。
/// 唯一被保留的用户态是 `enabled`（启停开关），见 `read_local_enabled` / `inject_enabled`。
fn seed_one_builtin(base: &Path, bp: &BuiltinPlugin) {
    match find_plugin_dir(base, bp.id) {
        Some(dir) => {
            if !builtin_needs_refresh(&dir, bp) {
                return; // 已是最新，跳过
            }
            // 刷新：保留用户启停状态
            let local_enabled = read_local_enabled(&dir);
            write_builtin_files(base, bp, local_enabled);
        }
        None => {
            // 全新安装（默认启用）
            write_builtin_files(base, bp, None);
        }
    }
}

/// 判定内置插件是否需要刷新覆盖本地副本。
///
/// 任一条件成立即刷新：
///   1. 内置 version > 本地 version（版本升级）；
///   2. 清单声明性内容变化（排除 enabled——那是用户态）；
///   3. 入口文件内容变化；
///   4. 本地 plugin.json 缺失 / 不可解析（目录处于破损态，重新种子）。
fn builtin_needs_refresh(dir: &Path, bp: &BuiltinPlugin) -> bool {
    let local_raw = match std::fs::read_to_string(dir.join("plugin.json")) {
        Ok(r) => r,
        Err(_) => return true, // plugin.json 缺失 → 重新种子
    };

    // 1) version 比较：内置 > 本地 → 刷新
    let builtin_ver = manifest_version(bp.manifest).unwrap_or_default();
    let local_ver = manifest_version(&local_raw).unwrap_or_default();
    if !builtin_ver.is_empty() && version_gt(&builtin_ver, &local_ver) {
        return true;
    }

    // 2) 清单声明性内容比较（排除 enabled）；任一侧解析失败 → 刷新
    match (
        normalize_manifest(bp.manifest),
        normalize_manifest(&local_raw),
    ) {
        (Some(bm), Some(lm)) => {
            if bm != lm {
                return true;
            }
        }
        _ => return true,
    }

    // 3) 入口文件内容比较
    let local_entry = std::fs::read_to_string(dir.join(bp.entry_name)).unwrap_or_default();
    if local_entry != bp.entry {
        return true;
    }

    false
}

/// 从 manifest 原始文本提取 version 字符串。
fn manifest_version(raw: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    v.get("version")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
}

/// 读取本地 plugin.json 的 enabled（用户启停状态）；缺失视为 None（按默认启用处理）。
fn read_local_enabled(dir: &Path) -> Option<bool> {
    let raw = std::fs::read_to_string(dir.join("plugin.json")).ok()?;
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("enabled").and_then(|e| e.as_bool()))
}

/// 归一化 manifest：移除用户态字段（enabled），仅保留声明性内容用于一致性比较。
fn normalize_manifest(raw: &str) -> Option<serde_json::Value> {
    let mut v: serde_json::Value = serde_json::from_str(raw).ok()?;
    if let Some(obj) = v.as_object_mut() {
        obj.remove("enabled");
    }
    Some(v)
}

/// 版本比较（"X.Y.Z" 数值段比较，兼容前导数字/预发布后缀截断）。
/// 返回 `a > b`。
fn version_gt(a: &str, b: &str) -> bool {
    parse_version(a) > parse_version(b)
}

/// 把版本串拆成数值段（取每段前导数字，忽略预发布后缀）。
fn parse_version(v: &str) -> Vec<u64> {
    v.trim()
        .split('.')
        .filter_map(|seg| {
            let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().ok()
        })
        .collect()
}

/// 写入内置插件文件（清单 + 入口 + 安装回执）。
///
/// `enabled` 传入 Some 时注入 plugin.json（保留用户启停）；None 用打包清单原样（默认启用）。
fn write_builtin_files(base: &Path, bp: &BuiltinPlugin, enabled: Option<bool>) {
    let dir = base.join(bp.id);
    if let Some(parent) = dir.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let manifest = match enabled {
        Some(e) => inject_enabled(bp.manifest, e).unwrap_or_else(|| bp.manifest.to_string()),
        None => bp.manifest.to_string(),
    };
    let _ = std::fs::write(dir.join("plugin.json"), manifest);
    let _ = std::fs::write(dir.join(bp.entry_name), bp.entry);
    // 安装回执（契约 §1.4）：审计与幂等识别
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": now,
        "builtin": true,
        "signatureStatus": "builtin",
    });
    let _ = std::fs::write(
        dir.join(".contract.json"),
        serde_json::to_string(&contract).unwrap_or_else(|_| "{}".into()),
    );
}

/// 向 manifest 注入 enabled 字段（保留其余内容），失败返回 None（调用方回退原样写入）。
fn inject_enabled(manifest: &str, enabled: bool) -> Option<String> {
    let mut v: serde_json::Value = serde_json::from_str(manifest).ok()?;
    if let Some(obj) = v.as_object_mut() {
        obj.insert("enabled".to_string(), serde_json::json!(enabled));
    }
    serde_json::to_string_pretty(&v).ok()
}

/// 文件权限：data 仅限插件 data/，fs 表示任意路径（高危）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilePermissions {
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub write: bool,
}

/// 监听端口：单端口或闭区间；0 与特权端口在校验阶段拒绝。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ListenPort {
    Single(u16),
    Range(u16, u16),
}

/// 监听声明。当前没有独立的用户授权通道，因此仅接受 loopback 与非特权端口。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListenSpec {
    pub host: Option<String>,
    pub port: Option<ListenPort>,
}

/// 插件权限白名单：缺省全部关闭；未知字段会使清单解析失败。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginPermissions {
    #[serde(default)]
    pub network: bool,
    #[serde(default)]
    pub data: FilePermissions,
    #[serde(default)]
    pub fs: FilePermissions,
    #[serde(default)]
    pub spawn: bool,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub listen: Option<ListenSpec>,
}

/// 插件清单（plugin.json）核心字段。
///
/// `type` 是 Rust 保留字，用 `plugin_type` 承载、serde 映射回 `type`；
/// `enabled` 缺省视为 true（未启停过的插件默认启用）；
/// `dir` 仅由 get_plugins 填充（插件所在目录名），不写回 plugin.json。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default, rename = "type")]
    pub plugin_type: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    /// 入口运行时：node / deno / bun / exe / none（契约 §2.1）
    #[serde(default)]
    pub runtime: String,
    /// 入口文件（相对插件目录）
    #[serde(default)]
    pub entry: String,
    /// 声明的 JSON-RPC 方法（契约 §2.1）
    #[serde(default)]
    pub methods: Vec<String>,
    /// 声明的能力白名单（缺省全拒绝）
    #[serde(default)]
    pub permissions: PluginPermissions,
    /// 运行状态：installed / running / ready / idle / busy / load_failed / crashed / disabled（契约 §3.2）
    #[serde(default = "default_status")]
    pub status: String,
    /// 安装时间（毫秒，来自 .contract.json，回退 plugin.json mtime）
    #[serde(default)]
    pub installed_at: u64,
    /// 插件作者（manifest.author，仅展示，不能作为信任依据）
    #[serde(default)]
    pub author: String,
    /// 来源信任状态：builtin / verified / local / unsigned；只由宿主安装回执填充。
    #[serde(default = "default_signature_status", skip_deserializing)]
    pub signature_status: String,
    /// 交互类型（V6.5 GUI 插件）："cli"（默认，命令行/stdout 交互）| "gui"（图形界面，
    /// 无 stdout，主脑需用 open_app + 截图 + 键鼠模拟操作）。缺省视为 "cli"。
    #[serde(default = "default_interaction_type")]
    pub interaction_type: String,
    /// GUI 插件：启动参数模板（如 `--input {input} --output {output}`），主脑调用时
    /// 用 params.vars 替换 `{占位符}`（V6.5 参数注入）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exe_args_template: Option<String>,
    /// GUI 插件：产物联动检查清单（预期输出文件路径，相对插件目录或绝对路径）。
    /// 调用完 GUI 后主脑用 checkOutput / check_env / list_dir 核验（V6.5 产物联动）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_files: Vec<String>,
}

fn default_interaction_type() -> String {
    "cli".to_string()
}

fn default_status() -> String {
    "installed".to_string()
}

fn default_signature_status() -> String {
    "unsigned".to_string()
}

/// 安装时用于读取 id 的严格清单（只需 id 字段，其余从 zip 内 plugin.json 全量保留）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginManifest {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    permissions: PluginPermissions,
}

/// 清单权限校验：无独立授权通道时，监听只接受回环地址和非特权固定端口/范围。
pub(crate) fn validate_plugin_permissions(p: &PluginPermissions) -> Result<(), AppError> {
    let Some(listen) = &p.listen else {
        return Ok(());
    };
    let host = listen.host.as_deref().unwrap_or("127.0.0.1").trim();
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return Err(AppError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("listen.host 仅允许回环地址，实际为 {host}"),
        ));
    }
    let valid_port = |port: u16| port >= 1024;
    let valid = match listen.port {
        None => true,
        Some(ListenPort::Single(port)) => valid_port(port),
        Some(ListenPort::Range(start, end)) => {
            valid_port(start) && valid_port(end) && start <= end
        }
    };
    if !valid {
        return Err(AppError::new(
            "PLUGIN_PERMISSION_DENIED",
            "listen.port 禁止 0、特权端口（<1024）和倒置范围",
        ));
    }
    Ok(())
}

fn default_true() -> bool {
    true
}

/// id 白名单：字母 / 数字 / 下划线 / 连字符，≤64 字符（防目录穿越 + 用作目录名）。
fn valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 读取 `dir/plugin.json` 并解析为 PluginInfo；失败返回 None（该目录视为非插件目录）。
pub(crate) fn parse_plugin_info(dir: &Path) -> Option<PluginInfo> {
    let raw = std::fs::read_to_string(dir.join("plugin.json")).ok()?;
    let mut info: PluginInfo = serde_json::from_str(&raw).ok()?;
    info.dir = dir.file_name().map(|s| s.to_string_lossy().to_string());
    // 运行状态：未运行的插件由 enabled 推导（契约 §4.7：installed / disabled）。
    if info.enabled {
        info.status = "installed".to_string();
    } else {
        info.status = "disabled".to_string();
    }
    // 安装时间：优先 .contract.json 的 installedAt，否则回退 plugin.json mtime。
    info.installed_at = read_installed_at(dir);
    info.signature_status = read_signature_status(dir);
    Some(info)
}

/// 读取插件安装时间（毫秒）。
fn read_installed_at(dir: &Path) -> u64 {
    // 1) .contract.json（契约 §1.4）
    if let Ok(raw) = std::fs::read_to_string(dir.join(".contract.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ts) = v.get("installedAt").and_then(|x| x.as_u64()) {
                return ts;
            }
        }
    }
    // 2) 回退：plugin.json 的 mtime（毫秒）
    std::fs::metadata(dir.join("plugin.json"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 从宿主安装回执读取信任状态；旧内置回执凭 builtin 标记识别，其余未知值一律未签名。
fn read_signature_status(dir: &Path) -> String {
    let Ok(raw) = std::fs::read_to_string(dir.join(".contract.json")) else {
        return default_signature_status();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return default_signature_status();
    };
    if v.get("builtin").and_then(|x| x.as_bool()) == Some(true) {
        return "builtin".to_string();
    }
    match v.get("signatureStatus").and_then(|x| x.as_str()) {
        Some("verified") => "verified".to_string(),
        Some("local") => "local".to_string(),
        Some("builtin") => "builtin".to_string(),
        _ => default_signature_status(),
    }
}

// ---------------------------------------------------------------------------
// get_plugins
// ---------------------------------------------------------------------------

/// 扫描 `base` 下所有子目录，解析各 plugin.json 返回已启用/禁用的插件列表。
/// 跳过隐藏目录（`.staging-*` 等）、无 plugin.json 或解析失败的目录。
///
/// `pub`：`plugin_runtime::query_toolchain_compile_args` 复用注册表筛选 toolchain 插件。
pub fn scan_plugins(base: &Path) -> Vec<PluginInfo> {
    let mut out: Vec<PluginInfo> = Vec::new();
    let Ok(entries) = std::fs::read_dir(base) else {
        return out; // plugins/ 不存在视为空
    };
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        if let Some(info) = parse_plugin_info(&p) {
            out.push(info);
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// 查找 id 对应的插件目录（folder 名可能 ≠ id，故扫描匹配）。
///
/// `pub`：`plugin_runtime::query_toolchain_compile_args` 按 id 定位插件目录。
pub fn find_plugin_dir(base: &Path, id: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(base).ok()?;
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        if parse_plugin_info(&p)
            .map(|info| info.id == id)
            .unwrap_or(false)
        {
            return Some(p);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// install_plugin_zip（防 Zip Slip）
// ---------------------------------------------------------------------------

/// 在 `base` 下递归找 `file_name`，返回相对 `base` 的路径（限深度，防深度遍历）。
fn find_file_rel(root: &Path, file_name: &str, max_depth: usize) -> Option<PathBuf> {
    fn walk(
        dir: &Path,
        file_name: &str,
        depth: usize,
        max_depth: usize,
        base: &Path,
        out: &mut Option<PathBuf>,
    ) {
        if out.is_some() || depth > max_depth {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, file_name, depth + 1, max_depth, base, out);
            } else if p.file_name().map(|s| s == file_name).unwrap_or(false) {
                *out = Some(p.strip_prefix(base).unwrap_or(&p).to_path_buf());
                return;
            }
        }
    }
    let mut result = None;
    walk(root, file_name, 0, max_depth, root, &mut result);
    result
}

/// 把 zip 解压到 staging 目录，防 Zip Slip + 拒符号链接。
/// 成功后返回 staging 目录；任何失败已自行清理 staging 并返回 Err。
fn extract_zip_safe(
    archive: &mut zip::ZipArchive<std::fs::File>,
    staging: &Path,
) -> Result<(), AppError> {
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| AppError::new("PLUGIN_INVALID", e.to_string()))?;

        // 拒绝符号链接 entry：防止 symlink 指向包外路径
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                return Err(AppError::new(
                    "PLUGIN_UNSAFE",
                    format!("插件包包含符号链接：{}", entry.name()),
                ));
            }
        }

        let name = entry.name().replace('\\', "/");
        let rel = Path::new(&name);

        // ⚠️ 防 Zip Slip 红线：拒绝 .. / 绝对路径 / Windows 盘符
        let bad = rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        });
        if bad {
            return Err(AppError::new(
                "PLUGIN_UNSAFE",
                format!("插件包包含非法路径：{name}（禁止 .. / 绝对路径 / 盘符）"),
            ));
        }

        if name.ends_with('/') {
            std::fs::create_dir_all(staging.join(rel))
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            continue;
        }
        let out = staging.join(rel);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        let mut w = std::fs::File::create(&out)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::io::copy(&mut entry, &mut w)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(())
}

/// 写入宿主安装回执。包内同名文件不可信，信任状态始终由本函数覆盖。
fn write_install_receipt(
    target: &Path,
    zip_path: &Path,
    signature_status: &str,
) -> Result<(), AppError> {
    let bytes = std::fs::read(zip_path)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("读取安装源失败：{e}")))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let source_sha256 = hex::encode(hasher.finalize());
    let mut receipt = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": now_millis(),
        "sourceArchiveSha256": source_sha256,
        "signatureStatus": signature_status,
    });
    if let Ok(raw) = std::fs::read_to_string(target.join(".contract.json")) {
        if let Ok(old) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(source) = old.get("source").and_then(|x| x.as_str()) {
                receipt["source"] = serde_json::json!(source);
            }
        }
    }
    std::fs::write(
        target.join(".contract.json"),
        serde_json::to_string_pretty(&receipt).unwrap_or_else(|_| "{}".into()),
    )
    .map_err(|e| AppError::new("PLUGIN_IO", format!("写入安装回执失败：{e}")))
}

/// 本地生成/未签名 ZIP 的安装入口；外部市场不得调用此入口绕过验签。
pub(crate) fn install_zip_to(base: &Path, zip_path: &Path) -> Result<PluginInfo, AppError> {
    install_zip_to_with_status(base, zip_path, "local")
}

/// 远程市场专用：必须用内嵌发布公钥验证整个 ZIP 的 minisign  detached 签名。
pub(crate) fn install_signed_zip_to(
    base: &Path,
    zip_path: &Path,
    signature: &str,
) -> Result<PluginInfo, AppError> {
    let pk = crate::gateway::integrity::release_public_key()
        .map_err(|e| AppError::new("PLUGIN_SIGNATURE_INVALID", e))?;
    install_signed_zip_to_with_key(base, zip_path, signature, &pk)
}

/// 可注入信任根的验签安装实现；验签永远先于 ZIP 解析与落盘。
pub(crate) fn install_signed_zip_to_with_key(
    base: &Path,
    zip_path: &Path,
    signature: &str,
    public_key: &minisign::PublicKey,
) -> Result<PluginInfo, AppError> {
    let bytes = std::fs::read(zip_path)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("读取待验签插件包失败：{e}")))?;
    crate::gateway::integrity::verify_index_sig_with_key(&bytes, signature, public_key)
        .map_err(|e| AppError::new("PLUGIN_SIGNATURE_INVALID", format!("插件包验签失败：{e}")))?;
    install_zip_to_with_status(base, zip_path, "verified")
}

/// 用户本地 ZIP：有旁置签名则必须验真；无签名仍可安装，但回执明确为 unsigned。
fn install_local_zip_to(base: &Path, zip_path: &Path) -> Result<PluginInfo, AppError> {
    let mut candidates = vec![
        PathBuf::from(format!("{}.minisig", zip_path.display())),
        zip_path.with_extension("minisig"),
        PathBuf::from(format!("{}.sig", zip_path.display())),
        zip_path.with_extension("sig"),
    ];
    candidates.dedup();
    if let Some(path) = candidates.into_iter().find(|p| p.is_file()) {
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| AppError::new("PLUGIN_IO", format!("读取插件签名失败：{e}")))?;
        let signature = crate::gateway::integrity::decode_key_file(&raw);
        return install_signed_zip_to(base, zip_path, &signature);
    }
    install_zip_to_with_status(base, zip_path, "unsigned")
}

/// 安装 zip 插件到 `base`：解压到 staging → 校验 plugin.json → 移入 `base/<id>/`。
/// 任一环节失败都会清理已解压文件并报错（绝不留下半成品 / 越界文件）。
fn install_zip_to_with_status(
    base: &Path,
    zip_path: &Path,
    signature_status: &str,
) -> Result<PluginInfo, AppError> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("无法打开插件包：{e}")))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("PLUGIN_INVALID", format!("不是有效的 zip 文件：{e}")))?;

    std::fs::create_dir_all(base).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let staging = base.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    // 1) 解压（Zip Slip 防护）；失败自动清理 staging
    if let Err(e) = extract_zip_safe(&mut archive, &staging) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }

    // 2) 必须存在 plugin.json（限深度 3 层，兼容 zip 根直出 / 单层包裹）
    let manifest_rel = match find_file_rel(&staging, "plugin.json", 3) {
        Some(p) => p,
        None => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new(
                "PLUGIN_INVALID",
                "插件包缺少 plugin.json，已清理解压文件",
            ));
        }
    };
    let manifest_abs = staging.join(&manifest_rel);
    let raw = match std::fs::read_to_string(&manifest_abs) {
        Ok(r) => r,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new(
                "PLUGIN_IO",
                format!("读取 plugin.json 失败：{e}"),
            ));
        }
    };
    let manifest: PluginManifest = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new(
                "PLUGIN_JSON",
                format!("plugin.json 解析失败：{e}"),
            ));
        }
    };
    if !valid_plugin_id(&manifest.id) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "PLUGIN_INVALID",
            "plugin.json 的 id 非法：只允许字母、数字、下划线、连字符（≤64 字符）",
        ));
    }
    if manifest.name.trim().is_empty() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "PLUGIN_INVALID",
            "plugin.json 缺少 name 字段",
        ));
    }
    if let Err(e) = validate_plugin_permissions(&manifest.permissions) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }
    let id = manifest.id.clone();

    // 3) 移入 base/<id>/（同名覆盖 = 升级）
    let target = base.join(&id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(format!("清理旧插件失败：{e}")))?;
    }
    // content_root = plugin.json 所在目录（staging 根或单层包裹目录）
    let content_root = manifest_rel
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default();
    let src = if content_root.as_os_str().is_empty() {
        staging.clone()
    } else {
        staging.join(&content_root)
    };
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    if let Err(e) = std::fs::rename(&src, &target) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("移动插件目录失败：{e}")));
    }
    // src 是 staging 子目录时，清理 staging 残留（空壳目录）
    if src != staging {
        let _ = std::fs::remove_dir_all(&staging);
    }

    // 4) 终验：target/plugin.json 必须存在
    if !target.join("plugin.json").is_file() {
        let _ = std::fs::remove_dir_all(&target);
        return Err(AppError::new(
            "PLUGIN_INVALID",
            "解压后未找到 plugin.json，已清理",
        ));
    }

    // 5) 覆盖包内回执后再返回；插件无法通过自带 .contract.json 伪造已签名状态。
    if let Err(e) = write_install_receipt(&target, zip_path, signature_status) {
        let _ = std::fs::remove_dir_all(&target);
        return Err(e);
    }
    parse_plugin_info(&target).ok_or_else(|| {
        let _ = std::fs::remove_dir_all(&target);
        AppError::new("PLUGIN_JSON", "plugin.json 解析失败，已清理")
    })
}

// ---------------------------------------------------------------------------
// web_to_plugin：一键网页转插件（V6.2.0 模块七 · 最后的大招）
// ---------------------------------------------------------------------------

/// 当前毫秒时间戳（与 .contract.json installedAt 一致）。
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 把目录下所有文件打包成 zip（相对路径写 entry；根直出，兼容 install_zip_to 校验）。
fn zip_directory(src: &Path, zip_path: &Path) -> Result<(), String> {
    use std::io::Write;
    let f = std::fs::File::create(zip_path).map_err(|e| e.to_string())?;
    let mut w = zip::ZipWriter::new(f);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                let p = e.path();
                let rel = p
                    .strip_prefix(base)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .to_string();
                if p.is_dir() {
                    walk(&p, base, out);
                } else {
                    out.push((rel, p));
                }
            }
        }
    }
    let mut files = Vec::new();
    walk(src, src, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    for (rel, abs) in files {
        w.start_file(rel.replace('\\', "/"), opts)
            .map_err(|e| e.to_string())?;
        let data = std::fs::read(&abs).map_err(|e| e.to_string())?;
        w.write_all(&data).map_err(|e| e.to_string())?;
    }
    w.finish().map_err(|e| e.to_string())?;
    Ok(())
}

/// 一键网页转插件：把前端 extractDom 抓取的网页精简 DOM 打包成符合 plugin.json
/// 契约的可安装插件（type=web-tool，暴露 getDom() 返回 DOM 结构）。
///
/// 链路：RPA 探测（extractDom）→ 前端传 dom → 生成 plugin.json + index.mjs + dom.html
/// → zip → install_zip_to（复用 Zip Slip / plugin.json / id 校验）→ plugins/<id>/。
#[tauri::command]
pub async fn web_to_plugin(dom: String, name: Option<String>) -> Result<PluginInfo, AppError> {
    if dom.trim().is_empty() {
        return Err(AppError::new(
            "WEB_TOOL_EMPTY_DOM",
            "网页 DOM 为空，请先挂载网页并完成 RPA 探测",
        ));
    }
    let ts = now_millis();
    let id = format!("web-tool-{ts}");
    let display = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "网页工具插件".to_string());

    // 1) 生成插件文件到临时目录
    let tmp = std::env::temp_dir().join(format!("wte-web-tool-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp)
        .map_err(|e| AppError::internal().with_detail(format!("创建临时目录失败：{e}")))?;

    let manifest = serde_json::json!({
        "id": id,
        "name": display,
        "version": "1.0.0",
        "type": "web-tool",
        "author": "WebToExeLhm",
        "description": "一键从网页提取的 DOM 工具插件：getDom() 返回抓取时的网页精简结构（RPA 探测产物）。",
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": true,
        "methods": ["getDom"],
        "permissions": { "data": { "read": true } },
        "hostMinVersion": "6.2.0"
    });
    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| AppError::internal().with_detail(format!("序列化 plugin.json 失败：{e}")))?;
    std::fs::write(tmp.join("plugin.json"), manifest_str)
        .map_err(|e| AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")))?;

    let index_mjs = r#"// web-tool-<id> · 一键网页转插件（RPA 探测产物）
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "handshake") {
    send({ jsonrpc: "2.0", id: msg.id, result: { contractVersion: "0.1.0", runtime: "node", methods: ["getDom"] } });
  } else if (msg.method === "getDom") {
    let dom = "";
    try { dom = fs.readFileSync(new URL("./dom.html", import.meta.url), "utf8"); } catch {}
    send({ jsonrpc: "2.0", id: msg.id, result: { dom } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
"#;
    std::fs::write(tmp.join("index.mjs"), index_mjs)
        .map_err(|e| AppError::internal().with_detail(format!("写 index.mjs 失败：{e}")))?;
    std::fs::write(tmp.join("dom.html"), dom.as_bytes())
        .map_err(|e| AppError::internal().with_detail(format!("写 dom.html 失败：{e}")))?;
    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": ts,
        "source": "web-to-plugin"
    });
    let contract_str = serde_json::to_string(&contract)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(tmp.join(".contract.json"), contract_str)
        .map_err(|e| AppError::internal().with_detail(format!("写 .contract.json 失败：{e}")))?;

    // 2) 打包 zip → install_zip_to（复用校验 + 原子移入）
    let zip_path = std::env::temp_dir().join(format!("wte-web-tool-{ts}.zip"));
    let pack = zip_directory(&tmp, &zip_path);
    let _ = std::fs::remove_dir_all(&tmp);
    if let Err(e) = pack {
        let _ = std::fs::remove_file(&zip_path);
        return Err(AppError::new("WEB_TOOL_PACK", format!("插件打包失败：{e}")));
    }
    let result = install_zip_to(&plugins_dir(), &zip_path);
    let _ = std::fs::remove_file(&zip_path);
    result
}

// ---------------------------------------------------------------------------
// exe_to_plugin（本地 EXE 转插件）
// ---------------------------------------------------------------------------

/// 生成 exe 插件的 get_system_prompt 文本：告诉主脑「这是什么工具 + 怎么调用」。
///
/// V6.5 GUI 插件：`interaction == "gui"` 时生成「无 stdout，用 open_app + 截图 + 键鼠模拟
/// 操作」的专属指引，让主脑知道不能直接拿返回值；`"cli"` 走原 runExe 通道。
fn exe_tool_system_prompt(
    id: &str,
    name: &str,
    desc: &str,
    interaction: &str,
    exe_args_template: Option<&str>,
    output_files: &[String],
) -> String {
    if interaction == "gui" {
        let template_hint = exe_args_template
            .filter(|t| !t.trim().is_empty())
            .map(|t| {
                format!(
                    "\n         启动参数模板：`{t}`（可用 vars 替换 `{{占位符}}`，如 {{ input }}、{{ output }}）"
                )
            })
            .unwrap_or_default();
        let output_hint = if output_files.is_empty() {
            "\n         预期输出：插件未声明 outputFiles，调用后请用 list_dir 检查插件目录或用户指定路径。".to_string()
        } else {
            format!(
                "\n         预期输出（产物联动）：调用后必须检查以下文件是否生成：{}（用 invoke_plugin(method=\"checkOutput\", params={{\"paths\":[...]}}) 或 list_dir 核验）。",
                output_files.join("、")
            )
        };
        format!(
            "你有一个本地 GUI 工具「{name}」（GUI 交互插件，id={id}）。\n\
             用途：{desc}\n\
             ⚠️【GUI 交互铁律】这是一个图形界面程序——你【无法直接获取它的返回值/stdout】。\n\
             调用方式（四步）：\n\
             1. 用 open_app 启动它（传启动参数模板，或 params={{ vars: {{ input: \"...\", output: \"...\" }} }} 注入参数）；{template_hint}\n\
             2. 启动后先用 wait_for_window 等窗口出现（Electron 常要 3~10 秒），再用 desktop_snapshot 看是否有 UIA 树；有则 desktop_find / desktop_act 按 ref 操作；\n\
             3. 无 UIA 树（自绘 / 游戏 / Electron）时用 desktop_look 看图拿文字与控件坐标，再用 desktop_pointer 确认屏幕范围，最后 desktop_input（click/type/key/hotkey/scroll/drag/focus）操作；\n\
             4. 若是文件交互（--input/--output），操作完成后用 invoke_plugin(pluginId=\"{id}\", method=\"checkOutput\", params={{\"paths\":[...]}}) 或 list_dir / check_env 核验输出文件是否生成。{output_hint}\n\
             能力边界：插件本身只负责启动进程与声明产物；扩展中心不能替你点界面，所有点击/输入都必须走 desktop_* 工具。\n\
             安全铁律（必须遵守）：该工具可能弹出窗口或修改文件，操作前先确认窗口标题；\
             绝对禁止向 GUI 注入包含 rm / del / format / shutdown / taskkill 等破坏性命令的输入。\
             底层已硬拦截：危险命令命中直接拒绝。"
        )
    } else {
        format!(
            "你有一个本地 EXE 工具「{name}」（本地 EXE 转插件，id={id}）。\n\
             用途：{desc}\n\
             调用方式：当任务需要该工具时，用 invoke_plugin(pluginId=\"{id}\", method=\"runExe\", params={{ args: [\"参数1\",\"参数2\"] }}) 调用，\n\
             返回 {{ stdout, stderr, code }}（stdout 为工具输出文本；无参数可传 args: []）。\n\
             长任务（转码 / 超分 / 打包等可能超过 30s 的命令）：不要死等 runExe，改用\n\
             runExeAsync 拿 jobId → 每隔 5~15 秒 pollExe(jobId) 看 done / stdoutTail / elapsedMs →\n\
             完成后用 invoke_plugin(pluginId=\"{id}\", method=\"checkOutput\", params={{\"paths\":[...]}}) 核验产物；必要时 killExe(jobId) 主动终止。runExe / runExeAsync 都支持\n\
             params.timeoutMs 临时指定超时（默认取插件声明的 timeoutMs，硬上限 30 分钟）。\n\
             安全铁律（必须遵守）：使用 runExe 时，绝对禁止执行包含 rm / del / format / shutdown /\
             rd / rmdir / diskpart / taskkill / cipher 等破坏性危险命令；如果确需执行，必须先请求用户二次确认。\
             底层已硬拦截：命中危险命令直接拒绝，不会真正执行。"
        )
    }
}

/// V6.3 toolchain 型 `--help` 探测：跑一次 `exe --help`，3s 超时强杀子进程。
/// 返回 stdout/stderr 非空合并文本（截断 2000 字符）；GUI 程序卡死/无输出 → None（跳过 --help）。
fn probe_help_output(exe_path: &Path) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let mut cmd = Command::new(exe_path);
    cmd.arg("--help")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    // Windows：防 GUI 程序跑 --help 时弹控制台窗口
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let start = Instant::now();
    // 3s 超时轮询 try_wait；超时强杀（GUI 程序 --help 会挂起弹窗）
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if start.elapsed() >= Duration::from_secs(3) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None; // 超时：视为无 help（GUI/卡死），跳过
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => return None,
        }
    }
    let mut out = String::new();
    let mut err = String::new();
    if let Some(mut so) = child.stdout.take() {
        let _ = so.read_to_string(&mut out);
    }
    if let Some(mut se) = child.stderr.take() {
        let _ = se.read_to_string(&mut err);
    }
    let combined = if !out.trim().is_empty() { out } else { err };
    let combined = combined.trim();
    if combined.is_empty() {
        return None;
    }
    Some(crate::plugin_runtime::truncate_chars(combined, 2000))
}

/// `--help` 解析出的一个参数（结构化，减少主脑瞎传参）。
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HelpArg {
    /// 主 flag（优先长选项），如 `--input`
    pub flag: String,
    /// 同一行的别名，如 `-i`
    pub aliases: Vec<String>,
    /// 值占位符（`<FILE>` / `PATH` / `[dir]`），无值参数为 None
    pub value: Option<String>,
    /// 值是否必填（`<FILE>` = true，`[FILE]` = false）
    pub required: bool,
    /// 参数说明
    pub desc: String,
}

/// 从 `--help` 文本解析参数结构。
///
/// 只做保守的格式识别（GNU / 常见 CLI 风格）：
///   `-i, --input <FILE>   输入文件`
///   `--output PATH        输出文件`
///   `--yes                覆盖确认`
/// 解析不出来就返回空数组——宁可没有 schema，也不编造参数。
pub fn parse_help_args(help: &str) -> Vec<HelpArg> {
    let mut out: Vec<HelpArg> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for line in help.lines() {
        let t = line.trim();
        if !t.starts_with('-') {
            continue;
        }
        // 跳过 `-----` 分隔线与纯横线
        if t.chars().all(|c| c == '-' || c.is_whitespace()) {
            continue;
        }
        let (flags, rest) = split_help_flags(t);
        if flags.is_empty() {
            continue;
        }
        let (value, required, after_meta) = take_help_metavar(rest);
        let desc = after_meta.trim().trim_start_matches('-').trim().to_string();
        // 主 flag：优先 `--long`，否则第一个
        let flag = flags
            .iter()
            .find(|f| f.starts_with("--"))
            .cloned()
            .unwrap_or_else(|| flags[0].clone());
        if !seen.insert(flag.clone()) {
            continue;
        }
        let aliases = flags.into_iter().filter(|f| f != &flag).collect();
        out.push(HelpArg {
            flag,
            aliases,
            value,
            required,
            desc,
        });
        if out.len() >= 60 {
            break;
        }
    }
    out
}

/// 拆出行首的 flag 组：`-i, --input` / `--output=FILE` / `-y`。
/// 返回 (flags, 剩余文本)；剩余文本以值占位符或说明开头。
fn split_help_flags(s: &str) -> (Vec<String>, &str) {
    let mut flags = Vec::new();
    let mut rest = s;
    loop {
        rest = rest.trim_start();
        if !rest.starts_with('-') {
            break;
        }
        // --flag=value：值直接跟等号
        if let Some(eq) = rest.find('=') {
            let (head, tail) = rest.split_at(eq);
            if head.len() > 1 && !head.contains(char::is_whitespace) && !head.contains(',') {
                flags.push(head.trim().to_string());
                return (flags, tail[1..].trim_start());
            }
        }
        let end = rest
            .find(|c: char| c.is_whitespace() || c == ',')
            .unwrap_or(rest.len());
        let tok = rest[..end].trim();
        if tok.len() <= 1 || tok.chars().all(|c| c == '-') {
            break;
        }
        flags.push(tok.to_string());
        rest = rest[end..].trim_start();
        if let Some(stripped) = rest.strip_prefix(',') {
            rest = stripped.trim_start();
            continue;
        }
        break;
    }
    (flags, rest)
}

/// 从剩余文本里取值占位符：`<FILE>`（必填）/ `[dir]`（可选）/ `PATH`（大写词）。
fn take_help_metavar(s: &str) -> (Option<String>, bool, &str) {
    let t = s.trim_start();
    if let Some(rest) = t.strip_prefix('<') {
        if let Some(end) = rest.find('>') {
            let name = rest[..end].trim();
            if !name.is_empty() {
                return (Some(name.to_string()), true, &rest[end + 1..]);
            }
        }
    }
    if let Some(rest) = t.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let name = rest[..end].trim();
            if !name.is_empty() && !name.contains(' ') {
                return (Some(name.to_string()), false, &rest[end + 1..]);
            }
        }
    }
    // 裸大写占位符（FILE / PATH / DIR）
    let end = t.find(|c: char| c.is_whitespace()).unwrap_or(t.len());
    let tok = &t[..end];
    if tok.len() >= 2
        && tok
            .chars()
            .all(|c| c.is_ascii_uppercase() || c == '_' || c == '/')
    {
        return (Some(tok.to_string()), false, &t[end..]);
    }
    (None, false, t)
}

/// 生成 exe 插件的 index.mjs（JSON-RPC over stdio）。
///
/// `help` 为 `--help` 实测输出（仅 toolchain 型，3s 超时强杀抓取）；有值时附加进
/// get_system_prompt，让主脑下一秒就知道这个命令行工具的参数/子命令。
/// V6.5 GUI 插件：`interaction == "gui"` 时 runExe 改为「启动探测」（进程常驻不等待退出，
/// 2s 内存活即返回 { launched, pid }），并新增 checkOutput 产物联动方法与参数模板替换。
/// 用 raw string + `__哨兵__` 替换（而非 format! 双写大括号），保证 JS 代码可读、零转义错位。
fn exe_tool_index_mjs(
    id: &str,
    name: &str,
    desc: &str,
    kind: &str,
    interaction: &str,
    exe_args_template: Option<&str>,
    output_files: &[String],
    help: Option<&str>,
    args_schema: &[HelpArg],
) -> String {
    let methods = if kind == "toolchain" {
        r#"["get_system_prompt", "getCompileArgs", "getArgsSchema", "runExe", "runExeAsync", "pollExe", "killExe", "checkOutput"]"#
    } else if interaction == "gui" {
        r#"["get_system_prompt", "runExe", "checkOutput"]"#
    } else {
        r#"["get_system_prompt", "runExe", "runExeAsync", "pollExe", "killExe", "checkOutput"]"#
    };
    let tpl = r#"// __ID__ · 本地 EXE 转插件（__KIND__）
// 【安全说明】本插件用 child_process.spawn 调用插件目录 bin/ 下复制的 exe。
//   遵守 docs/plugin-contract.md §4：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。
// 方法：
//   - get_system_prompt → 返回描述（主脑感知本工具与调用方式）
//   - runExe({args})   → spawn 本地 exe，返回 { stdout, stderr, code }
//   - getCompileArgs   → 返回 { extraArgs }（toolchain 型：默认参数作额外编译参数）
// 【安全红线】runExe 硬拦截破坏性命令（rm/del/format/shutdown/...），命中直接拒绝——
//   即使主脑被 Prompt Injection 诱导执行高危命令，底层也不会真的执行。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(here, "plugin.json"), "utf8"));
const exePath = path.join(here, manifest.exePath || "bin");
const defaultArgs = String(manifest.exeArgs || "").split(/\s+/).filter(Boolean);
// V6.5 GUI 插件：启动参数模板（含 {占位符}，主脑经 params.vars 替换）+ 产物联动清单。
const EXE_ARGS_TEMPLATE = "__EXE_ARGS_TEMPLATE__";
const OUTPUT_FILES = __OUTPUT_FILES__;
const IS_GUI = __IS_GUI__;
// V8.6 参数结构（从 --help 自动解析）：主脑可先 getArgsSchema 再传 args / vars。
const ARGS_SCHEMA = manifest.argsSchema || [];

// 危险命令清单（exe 名或参数 token 命中即拦截；全等匹配避免误伤 deliver.txt 之类）。
// V6.3 安全加固：补全 Windows LOLBins 与系统破坏/下载执行/改配置类命令，
// 与 Rust 侧 EXE_BLACKLIST 对齐（双保险：导入被黑名单拦，运行被这里拦）。
const DANGEROUS = [
  "rm", "del", "format", "shutdown", "rd", "rmdir", "diskpart", "taskkill", "cipher",
  "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "regsvr32",
  "reg", "regedit", "msconfig", "gpedit", "bcdedit", "bootcfg",
  "schtasks", "sc", "net", "psexec", "wmic", "rundll32",
  "certutil", "bitsadmin", "forfiles", "vssadmin", "wbadmin",
  "dism", "sfc", "wusa", "systemreset", "takeown", "icacls", "cacls", "mklink",
];
function dangerousHit(args) {
  const exeName = path.basename(exePath).toLowerCase().replace(/\.exe$/, "");
  if (DANGEROUS.includes(exeName)) return exeName;
  for (const a of args || []) {
    const t = String(a).toLowerCase();
    if (DANGEROUS.includes(t)) return t;
  }
  return null;
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

const SYSTEM_PROMPT = "__SYSTEM_PROMPT__";

// runExe 沙箱超时强杀（安全红线②）：任何被封装为插件的本地 exe 都必须有执行上限。
// 默认 30s（原 5s 会把 ffmpeg / 超分 / 打包这类真任务直接 kill）；插件可在 plugin.json
// 用 `timeoutMs` 声明自己的上限，调用时也可用 params.timeoutMs 临时指定（硬上限 30 分钟）。
const RUNEXE_TIMEOUT_MS = Math.max(1000, Number(manifest.timeoutMs) || 30000);
const RUNEXE_MAX_TIMEOUT_MS = 30 * 60 * 1000;
function resolveTimeout(params) {
  const asked = Number((params || {}).timeoutMs);
  if (!Number.isFinite(asked) || asked <= 0) return RUNEXE_TIMEOUT_MS;
  return Math.min(RUNEXE_MAX_TIMEOUT_MS, Math.max(1000, Math.floor(asked)));
}
// 单路输出上限：大输出不再无限堆内存（保留头 8 万字 + 尾 4 万字，中间标省略）。
const MAX_STREAM_CHARS = 120000;
function capStream(s) {
  if (s.length <= MAX_STREAM_CHARS) return s;
  return s.slice(0, 80000) + "\n...[中间 " + (s.length - 120000) + " 字符已省略]...\n" + s.slice(-40000);
}
// GUI 启动探测窗口：GUI 进程常驻不退出，2s 内存活即视为启动成功（不等待退出/不抓 stdout）。
const GUI_LAUNCH_DETECT_MS = 2000;

// V6.5 参数注入：把启动参数模板里的 {占位符} 用 params.vars 替换。
// 优先级：显式 args 数组 > 模板替换（EXE_ARGS_TEMPLATE 非空且含 {占位符}）> 默认 exeArgs。
function resolveArgs(params) {
  if (Array.isArray(params.args) && params.args.length) return params.args;
  if (EXE_ARGS_TEMPLATE) {
    const vars = params.vars || {};
    let t = EXE_ARGS_TEMPLATE;
    for (const [k, v] of Object.entries(vars)) {
      t = t.split("{" + k + "}").join(String(v));
    }
    const parts = t.split(/\s+/).filter(Boolean);
    if (parts.length) return parts;
  }
  return defaultArgs;
}

// V6.5 产物联动：检查预期输出文件是否生成（相对插件目录 or 绝对路径）。
function checkOutput(paths) {
  const list = Array.isArray(paths) && paths.length ? paths : OUTPUT_FILES;
  const results = list.map((p) => {
    const abs = path.isAbsolute(p) ? p : path.join(here, p);
    return { path: p, exists: fs.existsSync(abs) };
  });
  return {
    results,
    allExist: results.length > 0 && results.every((r) => r.exists),
    total: results.length,
  };
}

function runExe(params) {
  const args = resolveArgs(params || {});
  const timeoutMs = resolveTimeout(params);
  return new Promise((resolve) => {
    const danger = dangerousHit(args);
    if (danger) {
      resolve({ stdout: "", stderr: "", code: -1, error: "blocked: dangerous command: " + danger });
      return;
    }
    const child = spawn(exePath, args, { windowsHide: true, cwd: here });
    let stdout = "";
    let stderr = "";
    let settled = false;

    // ---- V6.5 GUI 分支：进程常驻，2s 内存活即返回 { launched, pid }，不等待退出 ----
    if (IS_GUI) {
      const launchTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({
          launched: true,
          pid: child.pid,
          args,
          note: "gui launched (detached, no stdout)",
        });
      }, GUI_LAUNCH_DETECT_MS);
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        // 2s 内退出：code 0 视为「瞬退成功」（GUI 可能自检后退出），非 0 视为启动失败
        resolve({
          launched: false,
          code,
          args,
          note: code === 0 ? "gui exited immediately (code 0)" : "gui failed to launch",
        });
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        resolve({ launched: false, code: -1, args, error: String(e) });
      });
      return;
    }

    // ---- CLI 分支（原逻辑）：超时强杀整棵进程树 ----
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      let killErr = "";
      try { child.kill("SIGKILL"); } catch (e) { killErr = String(e); }
      // 兜底：taskkill /T 强杀进程树（本插件内部逻辑，非用户导入工具，不受黑名单限制）
      try {
        const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        tk.on("error", () => {});
      } catch (e) { killErr = killErr || String(e); }
      resolve({
        stdout: capStream(stdout), stderr: capStream(stderr), code: -1,
        error: "timeout: killed after " + timeoutMs + "ms" + (killErr ? " (" + killErr + ")" : ""),
      });
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: capStream(stdout), stderr: capStream(stderr), code });
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: capStream(stdout), stderr: capStream(stderr), code: -1, error: String(e) });
    });
  });
}

// ---- 长任务通道（V8.6）：后台 spawn + 进度轮询 + 可强杀 ----
// 为什么需要：ffmpeg 转码 / 超分 / 压缩打包动辄几分钟，同步 runExe 会让主脑一直等；
// 这里把进程放到后台，主脑先用 runExeAsync 拿 jobId，再隔几秒 pollExe，最后 checkOutput 核产物。
const JOBS = new Map();
let jobSeq = 0;

function startExe(params) {
  const args = resolveArgs(params || {});
  const danger = dangerousHit(args);
  if (danger) return { ok: false, error: "blocked: dangerous command: " + danger };
  const timeoutMs = resolveTimeout(params);
  const child = spawn(exePath, args, { windowsHide: true, cwd: here });
  const job = {
    id: "job-" + (++jobSeq),
    pid: child.pid,
    args,
    timeoutMs,
    stdout: "",
    stderr: "",
    done: false,
    code: null,
    error: null,
    startedAt: Date.now(),
  };
  JOBS.set(job.id, job);
  const timer = setTimeout(() => {
    if (job.done) return;
    job.done = true;
    job.code = -1;
    job.error = "timeout: killed after " + timeoutMs + "ms";
    try { child.kill("SIGKILL"); } catch (e) {}
    try {
      const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      tk.on("error", () => {});
    } catch (e) {}
  }, timeoutMs);
  child.stdout.on("data", (d) => { if (job.stdout.length < 400000) job.stdout += d; });
  child.stderr.on("data", (d) => { if (job.stderr.length < 400000) job.stderr += d; });
  child.on("close", (code) => {
    if (!job.done) {
      job.done = true;
      job.code = code;
    }
    clearTimeout(timer);
  });
  child.on("error", (e) => {
    if (!job.done) {
      job.done = true;
      job.code = -1;
      job.error = String(e);
    }
    clearTimeout(timer);
  });
  return { ok: true, jobId: job.id, pid: job.pid, args, timeoutMs };
}

function pollExe(jobId) {
  const job = JOBS.get(String(jobId || ""));
  if (!job) return { ok: false, error: "unknown jobId: " + jobId };
  return {
    ok: true,
    jobId: job.id,
    done: job.done,
    code: job.code,
    error: job.error,
    pid: job.pid,
    elapsedMs: Date.now() - job.startedAt,
    timeoutMs: job.timeoutMs,
    stdoutTail: job.stdout.slice(-8000),
    stderrTail: job.stderr.slice(-4000),
    stdoutChars: job.stdout.length,
    stderrChars: job.stderr.length,
  };
}

function killExe(jobId) {
  const job = JOBS.get(String(jobId || ""));
  if (!job) return { ok: false, error: "unknown jobId: " + jobId };
  if (job.done) return { ok: true, jobId: job.id, done: true, note: "already finished" };
  job.done = true;
  job.code = -1;
  job.error = "killed by caller";
  try {
    const tk = spawn("taskkill", ["/pid", String(job.pid), "/T", "/F"], { windowsHide: true });
    tk.on("error", () => {});
  } catch (e) {}
  return { ok: true, jobId: job.id, done: true };
}

rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg || {};
  if (method === "handshake") {
    send({ jsonrpc: "2.0", id, result: { contractVersion: "0.1.0", runtime: "node", methods: __METHODS__ } });
  } else if (method === "get_system_prompt") {
    send({ jsonrpc: "2.0", id, result: { systemPrompt: SYSTEM_PROMPT } });
  } else if (method === "runExe") {
    const r = await runExe(params || {});
    send({ jsonrpc: "2.0", id, result: r });
  } else if (method === "runExeAsync") {
    send({ jsonrpc: "2.0", id, result: startExe(params || {}) });
  } else if (method === "pollExe") {
    send({ jsonrpc: "2.0", id, result: pollExe((params || {}).jobId) });
  } else if (method === "killExe") {
    send({ jsonrpc: "2.0", id, result: killExe((params || {}).jobId) });
  } else if (method === "checkOutput") {
    send({ jsonrpc: "2.0", id, result: checkOutput(params.paths) });
  } else if (method === "getCompileArgs") {
    send({ jsonrpc: "2.0", id, result: { extraArgs: defaultArgs } });
  } else if (method === "getArgsSchema") {
    send({ jsonrpc: "2.0", id, result: { args: ARGS_SCHEMA } });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method: " + method } });
  }
});
"#;
    // system_prompt 需转义为 JS 双引号字符串字面量（反斜杠 + 双引号 + 换行）。
    // 【V6.3 修复】此前漏转义换行：exe_tool_system_prompt 用 Rust `\n\` 续行生成
    // 多行 prompt，含真实 \n；替换进 `const SYSTEM_PROMPT = "..."` 后字符串跨行，
    // 触发 `SyntaxError: Invalid or unexpected token`，Node 启动即崩 → 「未回握手」。
    let mut prompt =
        exe_tool_system_prompt(id, name, desc, interaction, exe_args_template, output_files);
    if let Some(h) = help {
        prompt.push_str(&format!(
            "\n\n--- `--help` 实测输出（封装时自动抓取，供主脑了解本工具参数/子命令）---\n{h}"
        ));
    }
    if !args_schema.is_empty() {
        prompt.push_str(
            "\n\n--- 参数结构（自动解析，优先按这些 flag 传 args / vars，禁止臆造参数）---\n",
        );
        for a in args_schema {
            let alias = if a.aliases.is_empty() {
                String::new()
            } else {
                format!("（别名 {}）", a.aliases.join(" / "))
            };
            let val = a
                .value
                .as_deref()
                .map(|v| {
                    if a.required {
                        format!(" <{v}>")
                    } else {
                        format!(" [{v}]")
                    }
                })
                .unwrap_or_default();
            prompt.push_str(&format!("- {}{}{}：{}\n", a.flag, val, alias, a.desc));
        }
        prompt.push_str("也可先调用 getArgsSchema 拿结构化 JSON。\n");
    }
    let prompt = prompt
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r");
    // GUI 常量注入：模板字面量（JSON 数组 / 布尔 / 字符串），无转义风险。
    let output_files_json =
        serde_json::to_string(output_files).unwrap_or_else(|_| "[]".to_string());
    let template_literal = exe_args_template
        .map(|t| format!("{t}"))
        .unwrap_or_default();
    tpl.replace("__ID__", id)
        .replace("__KIND__", kind)
        .replace("__METHODS__", methods)
        .replace("__EXE_ARGS_TEMPLATE__", &template_literal)
        .replace("__OUTPUT_FILES__", &output_files_json)
        .replace(
            "__IS_GUI__",
            if interaction == "gui" {
                "true"
            } else {
                "false"
            },
        )
        .replace("__SYSTEM_PROMPT__", &prompt)
}

/// 本地 EXE → 插件：复制 exe 到 `plugins/<id>/bin/`，生成符合契约的
/// plugin.json（type=skill 或 toolchain）+ index.mjs + .contract.json，原子移入。
///
/// 契约约束（重要）：现有契约**没有**「主脑直接 spawn 本地 exe」的类型；
/// 通用调用通道是 `call_plugin_method`（JSON-RPC over stdio）。因此 exe 插件
/// 以 type=skill 让主脑感知（query_external_skills 按 methods 含 get_system_prompt
/// 列出；主脑加载该 prompt 后知道本工具与调用方式），index.mjs 内部用
/// child_process.spawn 调 bin/ 下 exe，对外暴露 runExe 方法。
/// 可注入插件根目录的版本（生产走 `plugins_dir`；单测传临时目录隔离 %APPDATA%）。
fn exe_to_plugin_in(
    base: &Path,
    exe_path: &str,
    name: Option<String>,
    description: Option<String>,
    exe_args: Option<String>,
    tool_type: Option<String>,
    interaction_type: Option<String>,
    exe_args_template: Option<String>,
    output_files: Option<Vec<String>>,
) -> Result<PluginInfo, AppError> {
    let src = Path::new(exe_path);
    // 1) 校验源 exe 存在且为 .exe
    if !src.is_file() {
        return Err(AppError::new(
            "EXE_TOOL_SRC",
            format!("源文件不存在：{exe_path}"),
        ));
    }
    let is_exe = src
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !is_exe {
        return Err(AppError::new("EXE_TOOL_SRC", "仅支持 .exe 可执行文件"));
    }
    let file_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::new("EXE_TOOL_SRC", "源文件名非 UTF-8"))?
        .to_string();

    // 安全红线①（V6.3 插件管家）：系统高危工具黑名单，绝对禁止封装为插件。
    // 双保险：手动导入（ExtensionCenter 手选）与自动吞噬（auto_install_exe）都过这里，
    // 防止主脑失控/被 Prompt Injection 诱导，把 cmd/powershell 等封装成插件搞崩系统。
    if is_blacklisted_exe(&file_name) {
        return Err(AppError::new(
            "EXE_TOOL_BLACKLIST",
            format!("「{file_name}」在系统高危黑名单内，禁止封装为插件"),
        ));
    }

    // 交互类型解析（V6.5 GUI 插件）：显式 "gui" 放行；GUI 子系统程序自动升级为 gui 模式
    // （不再一刀切 EXE_NO_CLI 拒绝——GUI 程序经 open_app + 截图 + 键鼠模拟可被主脑操作）；
    // 显式 "cli" 且是 GUI 子系统 → 仍拒绝（用户明确要 CLI，程序给不了 stdout）。
    let is_gui_subsystem = crate::exe_analysis::is_gui_subsystem(&src.to_string_lossy());
    let interaction = match interaction_type.as_deref() {
        Some("gui") => "gui",
        Some("cli") => {
            if is_gui_subsystem {
                return Err(AppError::new(
                    "EXE_NO_CLI",
                    format!(
                        "「{file_name}」是图形界面程序，无法作为命令行工具调用（No CLI）——请改用 GUI 交互模式封装或自带 CLI 的版本"
                    ),
                ));
            }
            "cli"
        }
        _ if is_gui_subsystem => "gui", // 未指定但检测到 GUI → 自动升级 gui
        _ => "cli",
    };

    // 2) id 白名单合法 + 显示名/描述/默认参数
    let ts = now_millis();
    let id = format!("local-tool-{ts}");
    let display = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| file_name.trim_end_matches(".exe").to_string());
    let desc = description
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("本地 EXE 工具：{file_name}"));
    let default_args = exe_args
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_default();
    let kind = match tool_type.as_deref() {
        Some("toolchain") => "toolchain",
        _ => "skill", // 默认 skill：主脑感知最强（methods 含 get_system_prompt）
    };

    // V6.3：toolchain 型跑一次 --help（3s 超时强杀）抓取输出，附加进 get_system_prompt。
    // GUI 程序（如 Trae）跑 --help 会弹窗卡死——超时即强杀并跳过，绝不阻塞封装。
    // skill 型直接用用户填写的用途描述（现状），不跑 --help。
    let help_out = if kind == "toolchain" {
        probe_help_output(&src)
    } else {
        None
    };
    // V8.6：把 --help 解析成参数结构，写进 plugin.json 与 systemPrompt，减少主脑臆造参数。
    let args_schema = help_out.as_deref().map(parse_help_args).unwrap_or_default();

    // 3) staging 原子写入 → rename 到 plugins/<id>/（避免半成品目录）
    let plugins_root = base.to_path_buf();
    if let Err(e) = std::fs::create_dir_all(&plugins_root) {
        return Err(AppError::internal().with_detail(format!("创建插件目录失败：{e}")));
    }
    let staging = plugins_root.join(format!(".staging-exe-{ts}"));
    let final_dir = plugins_root.join(&id);
    let _ = std::fs::remove_dir_all(&staging); // 防御性清理历史 staging
    let bin_dir = staging.join("bin");
    if let Err(e) = std::fs::create_dir_all(&bin_dir) {
        return Err(AppError::internal().with_detail(format!("创建 bin 目录失败：{e}")));
    }
    let dest_exe = bin_dir.join(&file_name);
    if let Err(e) = std::fs::copy(src, &dest_exe) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "EXE_TOOL_COPY",
            format!("复制 exe 失败：{e}"),
        ));
    }

    // 4) plugin.json（含自定义 exeName/exePath/exeArgs/toolType/interactionType，供 index.mjs 读取）
    let methods: Vec<&str> = if kind == "toolchain" {
        vec![
            "get_system_prompt",
            "getCompileArgs",
            "getArgsSchema",
            "runExe",
            "runExeAsync",
            "pollExe",
            "killExe",
            "checkOutput",
        ]
    } else if interaction == "gui" {
        vec!["get_system_prompt", "runExe", "checkOutput"]
    } else {
        vec![
            "get_system_prompt",
            "runExe",
            "runExeAsync",
            "pollExe",
            "killExe",
            "checkOutput",
        ]
    };
    // GUI 插件：默认参数模板与产物清单（过滤空值，避免塞 null/[] 进 manifest）
    let template = exe_args_template.filter(|t| !t.trim().is_empty());
    let outputs: Vec<String> = output_files
        .unwrap_or_default()
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect();
    let mut manifest = serde_json::json!({
        "id": id,
        "name": display,
        "version": "1.0.0",
        "type": kind,
        "author": "WebToExeLhm",
        "description": desc,
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": true,
        "methods": methods,
        "permissions": {
            "spawn": true,
            "data": { "read": true, "write": true },
            "fs": { "read": true, "write": true }
        },
        "hostMinVersion": "6.2.0",
        // 自定义扩展字段：index.mjs 读自身 plugin.json 定位 bin exe 与默认参数
        "exeName": file_name,
        "exePath": format!("bin/{file_name}"),
        "exeArgs": default_args,
        "toolType": kind,
        // V8.6：从 --help 解析出的参数结构（为空数组时主脑退回看原始 help）
        "argsSchema": args_schema,
        // 长任务超时（毫秒）：默认 30s，可在插件详情里改；调用时 params.timeoutMs 可临时覆盖。
        "timeoutMs": 30000,
        // V6.5 GUI 插件：交互类型（cli/gui）+ 参数注入模板 + 产物联动清单
        "interactionType": interaction
    });
    if let Some(t) = &template {
        manifest["exeArgsTemplate"] = serde_json::json!(t);
    }
    if !outputs.is_empty() {
        manifest["outputFiles"] = serde_json::json!(outputs);
    }
    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| AppError::internal().with_detail(format!("序列化 plugin.json 失败：{e}")))?;
    if let Err(e) = std::fs::write(staging.join("plugin.json"), manifest_str) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")));
    }

    // 5) index.mjs（JSON-RPC over stdio；GUI 模式注入模板 + 产物清单 + 启动探测）
    let index_mjs = exe_tool_index_mjs(
        &id,
        &display,
        &desc,
        kind,
        interaction,
        template.as_deref(),
        &outputs,
        help_out.as_deref(),
        &args_schema,
    );
    if let Err(e) = std::fs::write(staging.join("index.mjs"), index_mjs.as_bytes()) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 index.mjs 失败：{e}")));
    }

    // 6) .contract.json（安装回执）
    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": ts,
        "source": "exe-to-plugin",
        "signatureStatus": "local"
    });
    let contract_str = serde_json::to_string(&contract)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    if let Err(e) = std::fs::write(staging.join(".contract.json"), contract_str) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 .contract.json 失败：{e}")));
    }

    // 7) 原子移入：目标已存在（同 ts 几乎不可能）则先删，再 rename
    if final_dir.exists() {
        let _ = std::fs::remove_dir_all(&final_dir);
    }
    if let Err(e) = std::fs::rename(&staging, &final_dir) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "EXE_TOOL_RENAME",
            format!("移入插件目录失败：{e}"),
        ));
    }

    parse_plugin_info(&final_dir)
        .ok_or_else(|| AppError::new("EXE_TOOL_JSON", "写入后解析 plugin.json 失败"))
}

/// 本地 EXE → 插件（IPC 入口，见 `exe_to_plugin_in` 契约说明）。
///
/// V6.5 GUI 插件：`interaction_type` = "gui" 时允许封装 GUI 子系统程序（Trae 等），
/// 生成 GUI 交互模板（open_app + 截图 + 键鼠模拟指引）；`exe_args_template` 为启动参数
/// 模板（如 `--input {input}`），`output_files` 为产物联动检查清单。
#[tauri::command]
pub async fn exe_to_plugin(
    exe_path: String,
    name: Option<String>,
    description: Option<String>,
    exe_args: Option<String>,
    tool_type: Option<String>,
    interaction_type: Option<String>,
    exe_args_template: Option<String>,
    output_files: Option<Vec<String>>,
) -> Result<PluginInfo, AppError> {
    exe_to_plugin_in(
        &plugins_dir(),
        &exe_path,
        name,
        description,
        exe_args,
        tool_type,
        interaction_type,
        exe_args_template,
        output_files,
    )
}

// ---------------------------------------------------------------------------
// V8.0 · API / MCP 插件（Agent Reach）：URL 或 MCP 启动命令 → 自动生成适配器
// ---------------------------------------------------------------------------
// 需求：扩展中心可接入外部 API（https://api.xxx.com）或 MCP 服务（启动命令），
// 平台自动生成 plugin.json + index.mjs 适配器；API Key 用 DPAPI（Windows 系统级
// 加密，绑定本机+本用户）加密落盘，绝不明文写入 plugin.json / 前端日志——
// 只在插件进程 spawn 时解密注入环境变量 WTE_PLUGIN_SECRET（本进程内存态）。

/// 密钥保险箱目录：`%APPDATA%/WebToExeLhm/secrets/<plugin_id>.bin`（DPAPI 密文）。
fn secret_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("secrets")
}

/// DPAPI 加密（仅 Windows；非 Windows 退化为明文前加标记，开发机可测）。
#[cfg(windows)]
fn dpapi_encrypt(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPT_INTEGER_BLOB as DATA_BLOB,
    };
    let in_blob = DATA_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut out_blob: DATA_BLOB = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err("CryptProtectData 失败".to_string());
    }
    let out =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
    unsafe {
        windows_sys::Win32::Foundation::LocalFree(out_blob.pbData as _);
    }
    Ok(out)
}

/// DPAPI 解密。
#[cfg(windows)]
fn dpapi_decrypt(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPT_INTEGER_BLOB as DATA_BLOB,
    };
    let in_blob = DATA_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let mut out_blob: DATA_BLOB = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err("CryptUnprotectData 失败".to_string());
    }
    let out =
        unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
    unsafe {
        windows_sys::Win32::Foundation::LocalFree(out_blob.pbData as _);
    }
    Ok(out)
}

/// 加密存储 API Key（DPAPI 密文落盘到 secrets/<plugin_id>.bin）。
/// 明文只存在于本次调用栈，绝不写盘、不写日志。
pub fn secret_save(plugin_id: &str, plaintext: &str) -> Result<(), AppError> {
    let dir = secret_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::internal().with_detail(format!("创建密钥目录失败：{e}")))?;
    #[cfg(windows)]
    let cipher = dpapi_encrypt(plaintext.as_bytes())
        .map_err(|e| AppError::new("API_KEY_ENC", format!("加密 API Key 失败：{e}")))?;
    #[cfg(not(windows))]
    let cipher = {
        let mut v = b"plain:".to_vec();
        v.extend_from_slice(plaintext.as_bytes());
        v
    };
    let path = dir.join(format!("{plugin_id}.bin"));
    std::fs::write(&path, &cipher)
        .map_err(|e| AppError::internal().with_detail(format!("写密钥文件失败：{e}")))?;
    Ok(())
}

/// 读取并解密 API Key；不存在/解密失败返回 None（调用方按"未配置密钥"处理，绝不报明文）。
pub fn secret_load(plugin_id: &str) -> Option<String> {
    let path = secret_dir().join(format!("{plugin_id}.bin"));
    let cipher = std::fs::read(&path).ok()?;
    #[cfg(windows)]
    let plain = dpapi_decrypt(&cipher).ok()?;
    #[cfg(not(windows))]
    let plain = cipher;
    String::from_utf8(plain).ok()
}

/// 密钥是否已存在（只查文件，不解密、不读明文）。
pub fn secret_exists(plugin_id: &str) -> bool {
    secret_dir().join(format!("{plugin_id}.bin")).is_file()
}

/// 删除密钥（卸载插件时调用；幂等）。
pub fn secret_clear(plugin_id: &str) {
    let _ = std::fs::remove_file(secret_dir().join(format!("{plugin_id}.bin")));
}

/// 校验 API 插件输入：rest 必须 http(s):// + 主机名含点；mcp 命令非空。
/// pub(crate)：dsh_market 单测复用（验证 npx 一键接入命令可通过校验）。
pub(crate) fn validate_api_endpoint(endpoint: &str, api_kind: &str) -> Result<(), AppError> {
    let e = endpoint.trim();
    if e.is_empty() {
        return Err(AppError::new(
            "API_TOOL_SRC",
            "请填写 API 地址或 MCP 启动命令",
        ));
    }
    if api_kind == "mcp" {
        return Ok(()); // 启动命令自由输入，危险命令由适配器运行时拦截
    }
    let lower = e.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(AppError::new(
            "API_TOOL_SRC",
            "API 地址必须以 http:// 或 https:// 开头",
        ));
    }
    let host = e
        .split("://")
        .nth(1)
        .and_then(|s| s.split(['/', '?', '#']).next())
        .unwrap_or("");
    if !host.contains('.') {
        return Err(AppError::new(
            "API_TOOL_SRC",
            "API 地址的主机名无效（需含 .，如 api.xxx.com）",
        ));
    }
    Ok(())
}

/// 生成 API / MCP 插件适配器 index.mjs。
///
/// - rest：Node 22 全局 fetch 发请求，Key 从环境变量 WTE_PLUGIN_SECRET 读取（进程内存态）；
///   响应统一 { ok, status, ms, json, text }。
/// - mcp：spawn 启动命令（危险命令黑名单拦截），返回 { stdout, stderr, code }。
fn api_tool_index_mjs(id: &str, display: &str, desc: &str, api_kind: &str) -> String {
    let prompt = format!(
        "你是一个外部 {kind} 插件「{display}」。\n描述：{desc}\n调用方式：callApi({args_hint})\n返回 JSON-RPC 结果。\n【安全】API Key 由平台加密保管，仅在调用时注入进程，你无需也不应回显它。",
        kind = if api_kind == "mcp" { "MCP 服务" } else { "REST API" },
        args_hint = if api_kind == "mcp" {
            "{{ method: \"tools/list\" }} 列工具；{{ tool: \"工具名\", arguments: {{...}} }} 调工具"
        } else {
            "{ method, path?, body?, headers? }"
        },
    );
    let call_impl = if api_kind == "mcp" {
        // V8.2 F4：真 MCP 客户端（JSON-RPC 2.0 over stdio / NDJSON 单行帧）。
        // 旧实现只是 spawn 后等 5 秒抓 stdout —— MCP 服务在等客户端握手，永远抓不到任何输出。
        r#"let mcpProc = null;
let mcpBuf = "";
let mcpSeq = 0;
let mcpReady = false;
const mcpPending = new Map();

function mcpStop() {
  if (mcpProc) { try { mcpProc.kill(); } catch {} mcpProc = null; }
  for (const [, p] of mcpPending) { try { p.reject(new Error("MCP 进程已退出")); } catch {} }
  mcpPending.clear();
  mcpBuf = ""; mcpSeq = 0; mcpReady = false;
}

function mcpEnsure() {
  if (mcpProc && !mcpProc.killed) return mcpProc;
  const cmdline = String(manifest.endpoint || "").trim();
  if (!cmdline) throw new Error("未配置 MCP 启动命令");
  const parts = cmdline.split(/\s+/).filter(Boolean);
  let exe = parts[0];
  // V9.0 自定义外部 MCP：args/env 结构化存进 plugin.json（支持参数带空格 / 注入 API Key），
  // 预设插件没有这两个字段时行为与旧版完全一致。
  const args = parts.slice(1).concat(Array.isArray(manifest.mcpArgs) ? manifest.mcpArgs.map(String) : []);
  const extraEnv = manifest.env && typeof manifest.env === "object" ? manifest.env : {};
  const spawnEnv = { ...process.env };
  for (const [k, v] of Object.entries(extraEnv)) { if (k) spawnEnv[k] = String(v); }
  // npx/npm 走宿主下发的绝对路径（WTE_NPX），避免 PATH 里混入已断开的网络盘；
  // cwd 固定到宿主给定的安全本地目录（WTE_SAFE_CWD），绝不继承坏 cwd。
  const baseName = path.basename(exe).toLowerCase();
  if (["npx", "npx.cmd", "npm", "npm.cmd"].includes(baseName)) exe = process.env.WTE_NPX || exe;
  const safeCwd = process.env.WTE_SAFE_CWD || here;
  const exeName = path.basename(exe).toLowerCase().replace(/\.exe$/, "");
  if (DANGEROUS.includes(exeName)) throw new Error("blocked: dangerous command: " + exeName);
  // Windows 下 .cmd/.bat（npx.cmd）不能被 CreateProcess 直接执行，Node 18+ 会抛 EINVAL；
  // 统一经 cmd.exe /d /s /c 拉起，并对含空格的参数补引号。
  const q = (a) => (/[\s"]/.test(String(a)) ? '"' + String(a).replace(/"/g, '\\"') + '"' : String(a));
  const isCmd = /\.(cmd|bat)$/i.test(exe);
  const child = isCmd
    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [exe, ...args].map(q).join(" ")], { windowsHide: true, cwd: safeCwd, env: spawnEnv })
    : spawn(exe, args, { windowsHide: true, cwd: safeCwd, env: spawnEnv });
  child.stdout.on("data", (d) => {
    mcpBuf += d.toString();
    let i;
    while ((i = mcpBuf.indexOf("\n")) >= 0) {
      const line = mcpBuf.slice(0, i).trim();
      mcpBuf = mcpBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.id !== undefined && mcpPending.has(msg.id)) {
        const p = mcpPending.get(msg.id);
        mcpPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  });
  child.stderr.on("data", () => {}); // 吞掉日志，避免污染 stdout 的 JSON 帧
  child.on("error", (e) => {
    for (const [, p] of mcpPending) { try { p.reject(e); } catch {} }
    mcpPending.clear();
    mcpProc = null; mcpReady = false;
  });
  child.on("close", () => {
    for (const [, p] of mcpPending) { try { p.reject(new Error("MCP 进程已退出")); } catch {} }
    mcpPending.clear();
    mcpProc = null; mcpReady = false;
  });
  mcpProc = child;
  return child;
}

function mcpRequest(method, params, timeoutMs) {
  const child = mcpEnsure();
  const id = ++mcpSeq;
  const payload = { jsonrpc: "2.0", id, method };
  if (params !== undefined) payload.params = params;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (mcpPending.has(id)) { mcpPending.delete(id); reject(new Error("MCP 调用超时 " + timeoutMs + "ms: " + method)); }
    }, timeoutMs);
    mcpPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try { child.stdin.write(JSON.stringify(payload) + "\n"); }
    catch (e) { clearTimeout(timer); mcpPending.delete(id); reject(e); }
  });
}

async function mcpInit() {
  if (mcpReady) return;
  await mcpRequest("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "WebToExeLhm", version: "8.2.0" },
  }, 30000);
  mcpEnsure().stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  mcpReady = true;
}

async function callApi(params) {
  params = params || {};
  try {
    await mcpInit();
    const method = String(params.method || "");
    if (method === "tools/list") return { ok: true, json: await mcpRequest("tools/list", {}, 30000) };
    if (method === "shutdown") { mcpStop(); return { ok: true }; }
    const tool = String(params.tool || params.name || "").trim();
    if (!tool) {
      return { ok: false, error: "请传 tool（MCP 工具名）；先 callApi({method:'tools/list'}) 查看可用工具" };
    }
    const result = await mcpRequest("tools/call", {
      name: tool,
      arguments: params.arguments || params.args || {},
    }, 60000);
    return { ok: true, json: result };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}"#
    } else {
        r#"async function callApi(params) {
  const method = String(params.method || "GET").toUpperCase();
  const base = String(manifest.endpoint || "").replace(/\/+$/, "");
  const url = params.path ? base + "/" + String(params.path).replace(/^\/+/, "") : base;
  const headers = Object.assign({ "content-type": "application/json" }, params.headers || {});
  if (KEY) headers["Authorization"] = "Bearer " + KEY;
  const body = params.body !== undefined ? JSON.stringify(params.body) : undefined;
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method, headers, body });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, ms: Date.now() - t0, json, text: text.slice(0, 20000) };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) };
  }
}"#
    };
    let mut mcp_extra = "";
    if api_kind == "mcp" {
        mcp_extra = r#"
import { spawn } from "node:child_process";
const DANGEROUS = ["rm","del","format","shutdown","rd","rmdir","diskpart","taskkill","cipher","cmd","powershell","pwsh","wscript","cscript","mshta","regsvr32","reg","regedit","msconfig","gpedit","bcdedit","bootcfg","schtasks","sc","net","psexec","wmic","rundll32","certutil","bitsadmin","forfiles","vssadmin","wbadmin","dism","sfc","wusa","systemreset","takeown","icacls","cacls","mklink"];"#;
    }
    format!(
        r#"// {id} · {kind} 插件（Agent Reach · 平台自动生成）
// 契约：JSON-RPC 2.0 over stdio（NDJSON 单行帧），见 docs/plugin-contract.md §4。
// 方法：
//   - get_system_prompt → 返回描述（主脑感知本 API/MCP 服务）
//   - callApi({{ method, path?, body?, headers? }}) → REST 请求；MCP 形态为 ({{ command? }}) → spawn 命令
// 【安全】API Key 由宿主 DPAPI 加密保管，仅在 spawn 时注入 WTE_PLUGIN_SECRET（本进程内存态），
//   不落盘、不进日志；本适配器绝不打印该变量。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {{ fileURLToPath }} from "node:url";
{mcp_extra}
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(here, "plugin.json"), "utf8"));
const KEY = process.env.WTE_PLUGIN_SECRET || "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const rl = readline.createInterface({{ input: process.stdin, terminal: false }});
const SYSTEM_PROMPT = `{prompt}`;

{call_impl}

rl.on("line", async (line) => {{
  let req; try {{ req = JSON.parse(line); }} catch {{ return; }}
  const {{ id, method, params }} = req;
  try {{
    let result;
    if (method === "get_system_prompt") result = {{ prompt: SYSTEM_PROMPT }};
    else if (method === "callApi") result = await callApi(params || {{}});
    else result = {{ error: "unknown method: " + method }};
    send({{ id, result }});
  }} catch (e) {{
    send({{ id, error: {{ code: "PLUGIN_CALL_FAILED", message: String((e && e.message) || e) }} }});
  }}
}});
"#,
        id = id,
        kind = if api_kind == "mcp" {
            "MCP 服务"
        } else {
            "REST API"
        },
        mcp_extra = mcp_extra,
        prompt = prompt.replace('`', "'").replace("${", "\\${"),
        call_impl = call_impl,
    )
}

/// 就地重写插件适配器 `index.mjs`。
///
/// 用于旧版 MCP 插件升级：11-17 那批适配器不支持 JSON-RPC（没有 initialize/tools/list），
/// 只会一次性 spawn 命令 → MCP Hub 扫描永远是 0 个工具、路由找不到 server。
/// 挂载时把 adapter 一并刷新为当前模板，才能真正打通。
pub(crate) fn rewrite_plugin_adapter(
    dir: &Path,
    id: &str,
    display: &str,
    desc: &str,
    api_kind: &str,
) -> bool {
    let src = api_tool_index_mjs(id, display, desc, api_kind);
    std::fs::write(dir.join("index.mjs"), src.as_bytes()).is_ok()
}

/// API / MCP 地址 → 插件（纯逻辑，base=plugins 根目录，便于单测）。
pub fn api_to_plugin_in(
    base: &Path,
    endpoint: &str,
    api_kind: &str,
    name: Option<String>,
    description: Option<String>,
    api_key: Option<String>,
) -> Result<PluginInfo, AppError> {
    let kind = if api_kind == "mcp" { "mcp" } else { "rest" };
    let endpoint = endpoint.trim().to_string();
    validate_api_endpoint(&endpoint, kind)?;

    let ts = now_millis();
    let id = format!("local-api-{ts}");
    let display = name.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        if kind == "mcp" {
            endpoint
                .split_whitespace()
                .next()
                .unwrap_or("mcp")
                .to_string()
        } else {
            endpoint.clone()
        }
    });
    let desc = description
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if kind == "mcp" {
                format!("MCP 服务插件：{endpoint}")
            } else {
                format!("API 插件：{endpoint}")
            }
        });

    // staging 原子写入 → rename 到 plugins/<id>/
    let plugins_root = base.to_path_buf();
    if let Err(e) = std::fs::create_dir_all(&plugins_root) {
        return Err(AppError::internal().with_detail(format!("创建插件目录失败：{e}")));
    }
    let staging = plugins_root.join(format!(".staging-api-{ts}"));
    let final_dir = plugins_root.join(&id);
    let _ = std::fs::remove_dir_all(&staging);
    if let Err(e) = std::fs::create_dir_all(&staging) {
        return Err(AppError::internal().with_detail(format!("创建 staging 失败：{e}")));
    }

    let methods: Vec<&str> = vec!["get_system_prompt", "callApi"];
    let mut manifest = serde_json::json!({
        "id": id,
        "name": display,
        "version": "1.0.0",
        "type": "api",
        "author": "WebToExeLhm",
        "description": desc,
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": true,
        "methods": methods,
        "permissions": {
            "network": kind == "rest",
            "spawn": kind == "mcp",
            "data": { "read": true }
        },
        "hostMinVersion": "8.0.0",
        "apiKind": kind,
        "endpoint": endpoint,
    });
    // API Key：DPAPI 加密落盘；plugin.json 只留引用，绝不明文。
    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        if let Err(e) = secret_save(&id, key.trim()) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
        }
        manifest["credentialRef"] = serde_json::json!(format!("secrets/{id}.bin"));
        manifest["credentialKind"] = serde_json::json!("dpapi");
    }

    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| AppError::internal().with_detail(format!("序列化 plugin.json 失败：{e}")))?;
    if let Err(e) = std::fs::write(staging.join("plugin.json"), manifest_str) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")));
    }

    let index_mjs = api_tool_index_mjs(&id, &display, &desc, kind);
    if let Err(e) = std::fs::write(staging.join("index.mjs"), index_mjs.as_bytes()) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 index.mjs 失败：{e}")));
    }

    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": ts,
        "source": "api-to-plugin",
        "signatureStatus": "local"
    });
    if let Err(e) = std::fs::write(
        staging.join(".contract.json"),
        serde_json::to_string(&contract)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
    ) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 .contract.json 失败：{e}")));
    }

    if final_dir.exists() {
        let _ = std::fs::remove_dir_all(&final_dir);
    }
    if let Err(e) = std::fs::rename(&staging, &final_dir) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "API_TOOL_RENAME",
            format!("移入插件目录失败：{e}"),
        ));
    }

    parse_plugin_info(&final_dir)
        .ok_or_else(|| AppError::new("API_TOOL_JSON", "写入后解析 plugin.json 失败"))
}

/// API / MCP 地址 → 插件（IPC 入口）。
#[tauri::command]
pub async fn api_to_plugin(
    endpoint: String,
    api_kind: Option<String>,
    name: Option<String>,
    description: Option<String>,
    api_key: Option<String>,
    risk_labels: Option<Vec<String>>,
) -> Result<PluginInfo, AppError> {
    // —— L7 防线三 · 高危权限拦截（后端强制，防绕过前端标红）——
    // DSH 市场候选带 risk-high / risk-dangerous / risk-malicious 标签，或请求最高级
    // Shell 权限 / 读系统敏感环境变量 → 直接标红拒绝，绝不进入安装流程。
    // 前端标红只是提示，这里才是真正过不去的闸门（不可饶恕红线语义）。
    if let Some(labels) = &risk_labels {
        if crate::commands::dsh_market::plugin_is_high_risk(labels) {
            return Err(AppError::new(
                "REDLINE_FORBIDDEN",
                "该插件带高危标签（risk-high / risk-dangerous / risk-malicious），疑似请求最高级 Shell 权限或读取系统敏感环境变量，已标红拒绝接入。请自行评估仓库源码后手动安装，切勿自动接入。",
            ));
        }
    }
    api_to_plugin_in(
        &plugins_dir(),
        &endpoint,
        api_kind.as_deref().unwrap_or("rest"),
        name,
        description,
        api_key,
    )
}

/// 探测宿主可用的 npx 绝对路径（DSH 一键接入前置校验）。
///
/// 返回 `{ available, path, safeCwd }`：
///   - available=false 时前端友好提示「未安装 Node.js」并发起环境自愈，
///     绝不等到真正 spawn 时才让 Windows 弹「找不到网络路径」系统错误框；
///   - safeCwd 给出 %APPDATA%/WebToExeLhm/work 绝对路径，供诊断展示。
#[tauri::command]
pub fn npx_probe() -> serde_json::Value {
    let safe = crate::plugin_runtime::safe_workdir();
    match crate::plugin_runtime::resolve_npx() {
        Some(p) => serde_json::json!({
            "available": true,
            "path": p.display().to_string(),
            "safeCwd": safe.display().to_string(),
        }),
        None => serde_json::json!({
            "available": false,
            "path": "",
            "safeCwd": safe.display().to_string(),
        }),
    }
}

/// 接入 DSH 市场插件前的**包形态预检**（必查，防止「黄卡确认后才拉起失败」）。
///
/// DSH 市场里混着两类东西：
///   - 可执行的 MCP server（`bin` / `main` 存在）→ 可以 `npx -y name@ver` 拉起；
///   - DSH 宿主插件（只有 `dsh.bundle`，是 Cordis patch，没有 bin/main）→ `npx` 必报
///     `npm error could not determine executable to run`，只能装进 DSH 宿主。
/// 本命令用 `npm view` 读真实 package.json 字段，返回 `{ok, hasBin, hasMain, dshBundle, ...}`。
#[tauri::command]
pub async fn npm_probe_package(
    name: String,
    version: Option<String>,
) -> Result<serde_json::Value, AppError> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::new("NPM_PACKAGE_EMPTY", "包名不能为空"));
    }
    let ver = version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let spec = match ver.as_deref() {
        Some(v) => format!("{name}@{v}"),
        None => name.clone(),
    };
    let spec_for_probe = spec.clone();
    let out = tauri::async_runtime::spawn_blocking(move || run_npm_view(&spec_for_probe))
        .await
        .map_err(|e| AppError::new("NPM_PROBE_JOIN", format!("包形态探测线程异常：{e}")))?;

    Ok(match out {
        Ok(meta) => {
            let has_bin = json_entry_present(meta.get("bin"));
            let has_main = meta
                .get("main")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let dsh_bundle = json_entry_present(meta.get("dsh"));
            serde_json::json!({
                "ok": true,
                "spec": spec,
                "name": meta.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                "version": meta.get("version").and_then(|v| v.as_str()).unwrap_or(""),
                "hasBin": has_bin,
                "hasMain": has_main,
                "dshBundle": dsh_bundle,
                "runnable": has_bin || has_main,
                "detail": if dsh_bundle && !(has_bin || has_main) {
                    "package.json 只有 dsh.bundle（Cordis patch）——这是 DSH 宿主插件，不是 MCP server，npx 无法拉起"
                } else if has_bin || has_main {
                    "package.json 有可执行入口（bin/main），可用 npx 拉起"
                } else {
                    "package.json 无 bin / main —— npx 无法确定可执行文件"
                },
            })
        }
        Err(detail) => serde_json::json!({
            "ok": false,
            "spec": spec,
            "hasBin": false,
            "hasMain": false,
            "dshBundle": false,
            "runnable": false,
            "detail": detail,
        }),
    })
}

/// JSON 字段「存在且非空」判定（bin 可能是字符串或对象，dsh 可能是对象）。
fn json_entry_present(v: Option<&serde_json::Value>) -> bool {
    match v {
        Some(serde_json::Value::Null) | None => false,
        Some(serde_json::Value::String(s)) => !s.trim().is_empty(),
        Some(serde_json::Value::Array(a)) => !a.is_empty(),
        Some(serde_json::Value::Object(o)) => !o.is_empty(),
        _ => true,
    }
}

/// 调用 `npm view <spec> name version bin main dsh --json`（25s 超时，Windows 隐藏控制台）。
fn run_npm_view(spec: &str) -> Result<serde_json::Value, String> {
    use std::process::{Command, Stdio};
    let npx = crate::plugin_runtime::resolve_npx().ok_or("未找到 npx（请先安装 Node.js）")?;
    // npx 同目录下的 npm.cmd：绿色 Node 与系统 Node 都能命中
    let npm = npx
        .parent()
        .map(|d| d.join(if cfg!(windows) { "npm.cmd" } else { "npm" }))
        .filter(|p| p.is_file())
        .ok_or_else(|| format!("未找到 npm（npx 路径：{}）", npx.display()))?;

    let mut cmd = Command::new(&npm);
    cmd.arg("view")
        .arg(spec)
        .args(["name", "version", "bin", "main", "dsh", "--json"])
        .env("npm_config_yes", "true")
        .env("npm_config_update_notifier", "false")
        .env("npm_config_fund", "false")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("拉起 npm 失败：{e}"))?;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    return Err("npm view 超时（25s）—— 可能无网络或 npm 源不可达".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(e) => return Err(format!("等待 npm 失败：{e}")),
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("读取 npm 输出失败：{e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let brief = err.lines().take(3).collect::<Vec<_>>().join(" ");
        return Err(format!(
            "npm view 失败：{}",
            if brief.is_empty() {
                "无输出".to_string()
            } else {
                brief
            }
        ));
    }
    // npm view --json 有时会返回数组（多版本命中），取第一个对象
    let parsed: serde_json::Value =
        serde_json::from_str(&stdout).map_err(|e| format!("npm view 返回非 JSON：{e}"))?;
    match parsed {
        serde_json::Value::Array(mut arr) if !arr.is_empty() => Ok(arr.remove(0)),
        v @ serde_json::Value::Object(_) => Ok(v),
        _ => Err("npm view 无该包信息（包名或版本不存在）".to_string()),
    }
}

/// 更新 / 设置已安装 API 插件的密钥（DPAPI 加密落盘，幂等）。
#[tauri::command]
pub async fn api_key_set(
    plugin_id: String,
    api_key: String,
) -> Result<super::build::SimpleOk, AppError> {
    if api_key.trim().is_empty() {
        return Err(AppError::new("API_KEY_EMPTY", "密钥不能为空"));
    }
    secret_save(&plugin_id, api_key.trim())?;
    Ok(super::build::SimpleOk { ok: true })
}

/// 清除已安装 API 插件的密钥（卸载时调用，幂等）。
#[tauri::command]
pub async fn api_key_clear(plugin_id: String) -> Result<super::build::SimpleOk, AppError> {
    secret_clear(&plugin_id);
    Ok(super::build::SimpleOk { ok: true })
}

// ---------------------------------------------------------------------------
// search_local_exe（主脑自主吞噬 V6.3：按关键字扫本机 exe）
// ---------------------------------------------------------------------------

/// 本地 EXE 搜索结果（供前端弹窗确认多结果）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalExeHit {
    pub path: String,
    pub name: String,
}

/// 系统高危工具黑名单：拥有极高系统权限，禁止封装为插件（安全红线①）。
/// 黑名单同时作用于 search_local_exe 过滤、auto_install/confirm 入口与
/// exe_to_plugin_in 统一拦截（双保险），防止主脑失控/被诱导把系统工具封装成插件。
/// V6.3 安全加固：补全 Windows LOLBins（Living Off the Land Binaries）与高危系统命令，
/// 绝不允许可执行脚本/下载/改配置/改 ACL/管理服务或计划任务/改卷影的二进制被导入为插件。
const EXE_BLACKLIST: &[&str] = &[
    // 命令解释器 / 脚本宿主
    "cmd",
    "powershell",
    "pwsh",
    "wscript",
    "cscript",
    "mshta",
    "regsvr32",
    // 注册表 / 系统配置
    "reg",
    "regedit",
    "msconfig",
    "gpedit",
    "bcdedit",
    "bootcfg",
    "sysprep",
    // 进程 / 服务 / 任务
    "taskkill",
    "taskmgr",
    "tasklist",
    "shutdown",
    "schtasks",
    "sc",
    "net",
    "psexec",
    // 文件系统破坏 / ACL / 卷
    "diskpart",
    "format",
    "rmdir",
    "cipher",
    "takeown",
    "icacls",
    "cacls",
    "attrib",
    "mklink",
    "replace",
    "vssadmin",
    "wbadmin",
    "fsutil",
    // 下载 / 执行远程内容（LOLBins）
    "certutil",
    "bitsadmin",
    "forfiles",
    "rundll32",
    "wmic",
    // 系统镜像 / 更新
    "dism",
    "sfc",
    "wusa",
    "systemreset",
];

/// 文件名（去扩展名、小写）是否命中系统高危黑名单（安全红线①）。
fn is_blacklisted_exe(file_name: &str) -> bool {
    let stem = file_name
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(file_name)
        .to_lowercase();
    EXE_BLACKLIST.contains(&stem.as_str())
}

/// 扫描深度 / 条目 / 命中上限：大目录（Program Files）递归极易卡，必须硬上限防卡死。
const SEARCH_MAX_DEPTH: usize = 6;
const SEARCH_MAX_VISIT: usize = 20_000;
const SEARCH_MAX_HITS: usize = 30;

/// 常用搜索根目录（存在才加入，避免缺目录时报错）。
fn search_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for var in [
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        if let Ok(p) = std::env::var(var) {
            let b = PathBuf::from(p);
            if b.is_dir() {
                roots.push(b);
            }
        }
    }
    // 每用户安装默认目录（LOCALAPPDATA\Programs），单独补一条避免重复扫描整个 LOCALAPPDATA
    if let Ok(app) = std::env::var("LOCALAPPDATA") {
        let prog = PathBuf::from(app).join("Programs");
        if prog.is_dir() {
            roots.push(prog);
        }
    }
    roots
}

/// 文件名（含路径段）是否命中关键字（大小写不敏感子串）。
fn exe_name_hits(path: &Path, kw_lower: &str) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.to_lowercase().contains(kw_lower))
        .unwrap_or(false)
}

/// 递归扫描单个根目录，收集文件名含关键字且 .exe 结尾的命中。
fn walk_exe_dir(
    dir: &Path,
    kw_lower: &str,
    depth: usize,
    visited: &mut usize,
    hits: &mut Vec<LocalExeHit>,
    seen: &mut HashSet<String>,
) {
    if depth > SEARCH_MAX_DEPTH || *visited >= SEARCH_MAX_VISIT || hits.len() >= SEARCH_MAX_HITS {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        if *visited >= SEARCH_MAX_VISIT || hits.len() >= SEARCH_MAX_HITS {
            return;
        }
        *visited += 1;
        let p = e.path();
        let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        // 跳过点目录 / Windows 系统目录（避免钻进 System32 大海捞针）
        if fname.starts_with('.')
            || fname.eq_ignore_ascii_case("Windows")
            || fname.eq_ignore_ascii_case("System32")
        {
            continue;
        }
        if p.is_dir() {
            walk_exe_dir(&p, kw_lower, depth + 1, visited, hits, seen);
        } else if p
            .extension()
            .and_then(|x| x.to_str())
            .map(|x| x.eq_ignore_ascii_case("exe"))
            .unwrap_or(false)
            && exe_name_hits(&p, kw_lower)
            && !is_blacklisted_exe(fname)
        {
            let canon = p.to_string_lossy().to_lowercase();
            if seen.insert(canon) {
                hits.push(LocalExeHit {
                    path: p.to_string_lossy().to_string(),
                    name: fname.to_string(),
                });
            }
        }
    }
}

/// `where` 兜底：PATH 上能直接命中的 exe（目录扫描覆盖不到的注册入口）。
#[cfg(windows)]
fn where_fallback(keyword: &str) -> Vec<LocalExeHit> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut out = Vec::new();
    let output = std::process::Command::new("cmd")
        .args(["/C", "where", keyword])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    if let Ok(output) = output {
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let p = Path::new(line);
            if p.extension()
                .and_then(|x| x.to_str())
                .map(|x| x.eq_ignore_ascii_case("exe"))
                .unwrap_or(false)
                && !is_blacklisted_exe(p.file_name().and_then(|n| n.to_str()).unwrap_or(line))
            {
                out.push(LocalExeHit {
                    path: line.to_string(),
                    name: p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(line)
                        .to_string(),
                });
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn where_fallback(_keyword: &str) -> Vec<LocalExeHit> {
    Vec::new()
}

/// 搜索核心（纯函数，命令与自动吞噬编排共用）：白名单目录递归 + `where` 兜底，
/// 黑名单（安全红线①）已在 walk_exe_dir / where_fallback 过滤。
fn search_local_exe_impl(keyword: &str) -> Result<Vec<LocalExeHit>, AppError> {
    let kw = keyword.trim();
    if kw.is_empty() {
        return Err(AppError::new("SEARCH_EMPTY_KEYWORD", "搜索关键字不能为空"));
    }
    let kw_lower = kw.to_lowercase();
    let mut hits: Vec<LocalExeHit> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut visited: usize = 0;
    for root in search_roots() {
        walk_exe_dir(&root, &kw_lower, 0, &mut visited, &mut hits, &mut seen);
        if hits.len() >= SEARCH_MAX_HITS {
            break;
        }
    }
    // `where` 兜底补漏（PATH 命中），去重
    if hits.len() < SEARCH_MAX_HITS {
        for h in where_fallback(kw) {
            if hits
                .iter()
                .all(|x| x.path.to_lowercase() != h.path.to_lowercase())
            {
                hits.push(h);
                if hits.len() >= SEARCH_MAX_HITS {
                    break;
                }
            }
        }
    }
    Ok(hits)
}

/// IPC：按关键字搜索本机 exe（常用目录递归 + `where` 兜底，多结果交前端弹窗确认）。
#[tauri::command]
pub async fn search_local_exe(keyword: String) -> Result<Vec<LocalExeHit>, AppError> {
    search_local_exe_impl(&keyword)
}

/// 自动吞噬（Auto-Scavenge）结果：已封装 / 需要用户从候选中确认（两阶段异步）。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum AutoInstallOutcome {
    Installed {
        info: PluginInfo,
    },
    NeedsChoice {
        keyword: String,
        candidates: Vec<LocalExeHit>,
    },
}

/// 主脑「自动吞噬」编排：搜索 → 唯一则封装，多个则返回候选取舍，零个则报错。
/// 纯函数（base 注入），便于单测。
pub(crate) fn auto_install_exe_in(
    base: &Path,
    keyword: &str,
) -> Result<AutoInstallOutcome, AppError> {
    let hits = search_local_exe_impl(keyword)?;
    match hits.len() {
        0 => Err(AppError::new(
            "AUTO_INSTALL_NOT_FOUND",
            format!("未在常用目录找到「{keyword}」，请确认已安装"),
        )),
        1 => {
            let info = exe_to_plugin_in(
                base,
                &hits[0].path,
                None,
                None,
                None,
                Some("skill".to_string()),
                None,
                None,
                None,
            )?;
            Ok(AutoInstallOutcome::Installed { info })
        }
        _ => Ok(AutoInstallOutcome::NeedsChoice {
            keyword: keyword.trim().to_string(),
            candidates: hits,
        }),
    }
}

/// 用户从候选中确认后恢复：复验黑名单（防前端绕过）→ 封装。
pub(crate) fn confirm_auto_install_in(base: &Path, exe_path: &str) -> Result<PluginInfo, AppError> {
    let file_name = Path::new(exe_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if is_blacklisted_exe(file_name) {
        return Err(AppError::new(
            "EXE_TOOL_BLACKLIST",
            format!("「{exe_path}」在黑名单内，禁止封装为插件"),
        ));
    }
    exe_to_plugin_in(
        base,
        exe_path,
        None,
        None,
        None,
        Some("skill".to_string()),
        None,
        None,
        None,
    )
}

/// 插件管家「自动吞噬」：搜索 → 唯一则直接封装，多个则返回候选取舍。
#[tauri::command]
pub async fn auto_install_exe(keyword: String) -> Result<AutoInstallOutcome, AppError> {
    auto_install_exe_in(&plugins_dir(), &keyword)
}

/// 插件管家：用户在候选弹窗中点选后恢复封装（复验黑名单）。
#[tauri::command]
pub async fn confirm_auto_install(exe_path: String) -> Result<PluginInfo, AppError> {
    confirm_auto_install_in(&plugins_dir(), &exe_path)
}

// ---------------------------------------------------------------------------
// scavenge_skill（V8.0 能力缺口感知与自主补全：GitHub 技能吞噬）
// ---------------------------------------------------------------------------
//
// 核心链路（两阶段异步，对齐 EXE 版 auto_install_exe + confirm_auto_install）：
//   1. scavenge_skill(keyword)  —— GitHub 搜索（Star 排序）→ 顶部仓库 README →
//                                  免Key网关免费 LLM 评估（CLI 可调用 + 符合需求）
//                                  → Ok(Awaiting{ repo }) 交前端黄卡【允许/拒绝】
//   2. confirm_scavenge_skill(repo_url, keyword) —— 用户点【允许并安装】后：
//                                  下载 ZIP → 安全扫描红线 → 生成 plugin.json 契约
//                                  → 热重载 → 返回 PluginInfo
//
// 安全红线（必须，缺一不装）：
//   - 下载只在用户点【允许并安装】之后（搜索只读 README，绝不下载）；
//   - 解压后扫描高危可执行（*.exe/*.dll/*.bat/*.ps1/*.sh + 可执行位 + 下载后执行/反弹 shell/混淆脚本）；
//   - 仓库/文件名黑名单复用 EXE_BLACKLIST 语义；
//   - 解压路径经防 Zip Slip（extract_zip_safe）+ guard_path 前缀校验，只落 plugins/。

const GITHUB_API: &str = "https://api.github.com";
const GITHUB_RAW: &str = "https://raw.githubusercontent.com";
const GITHUB_ZIP: &str = "https://codeload.github.com";
const GH_SEARCH_PER_PAGE: usize = 10;
const GH_DOWNLOAD_MAX_BYTES: usize = 50 * 1024 * 1024;
const README_EXCERPT_LEN: usize = 2000;

/// GitHub 搜索结果条目（内部）。
#[derive(Debug, Clone)]
struct GithubRepoItem {
    full_name: String,
    html_url: String,
    stars: u64,
    description: String,
    default_branch: String,
}

/// 前端候选（黄卡展示用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoCandidate {
    pub full_name: String,
    pub html_url: String,
    pub stars: u64,
    pub description: String,
    pub default_branch: String,
    pub readme_excerpt: String,
    pub reason: String,
}

/// scavenge_skill 结果：已进入待确认（Awaiting）→ 前端黄卡。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum ScavengeOutcome {
    Awaiting {
        keyword: String,
        repo: GithubRepoCandidate,
    },
}

/// GitHub API 搜索仓库（Star 排序），返回顶部候选列表。
async fn github_search(keyword: &str) -> Result<Vec<GithubRepoItem>, AppError> {
    // GitHub API 在境外：必须直连，否则 reqwest 拾取沙箱注入的 HTTP_PROXY(127.0.0.1:52881)
    // 拦截境外域名 → 搜索失败。对齐 pollinations 502 修复（no_proxy 强制直连）。
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("GH_CLIENT", format!("初始化 GitHub 客户端失败：{e}")))?;
    let resp = client
        .get(format!("{GITHUB_API}/search/repositories"))
        .header("User-Agent", "WebToExeLhm")
        .header("Accept", "application/vnd.github+json")
        .query(&[
            ("q", keyword.trim()),
            ("sort", "stars"),
            ("order", "desc"),
            ("per_page", &GH_SEARCH_PER_PAGE.to_string()),
        ])
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| AppError::new("GH_SEARCH", format!("GitHub 搜索失败：{e}")))?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let msg = if status == 403 {
            "GitHub API 限流（未认证 60 次/小时），请稍后再试或配置 token".to_string()
        } else {
            format!("GitHub API 返回 HTTP {status}")
        };
        return Err(AppError::new("GH_SEARCH", msg));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| AppError::new("GH_SEARCH", format!("解析 GitHub 响应失败：{e}")))?;
    let mut out = Vec::new();
    for item in v["items"].as_array().unwrap_or(&vec![]) {
        let full_name = item["full_name"].as_str().unwrap_or("").to_string();
        if full_name.is_empty() {
            continue;
        }
        out.push(GithubRepoItem {
            full_name,
            html_url: item["html_url"].as_str().unwrap_or("").to_string(),
            stars: item["stargazers_count"].as_u64().unwrap_or(0),
            description: item["description"].as_str().unwrap_or("").to_string(),
            default_branch: item["default_branch"]
                .as_str()
                .unwrap_or("HEAD")
                .to_string(),
        });
    }
    Ok(out)
}

/// 拉取仓库 README（raw.githubusercontent，HEAD 解析默认分支）。
async fn fetch_readme(owner: &str, repo: &str, branch: &str) -> Result<String, AppError> {
    use base64::Engine;
    // 境外直连 no_proxy（对齐 502 修复）。实测：raw.githubusercontent.com 在本环境
    // 完全不可达（直连/代理均 HTTP 000/56），而 api.github.com 直连可达——故优先
    // 走 api /repos/{owner}/{repo}/readme（base64 解码），raw 仅作 fallback。
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("GH_CLIENT", format!("初始化 README 客户端失败：{e}")))?;
    let api_url = format!("{GITHUB_API}/repos/{owner}/{repo}/readme");
    if let Ok(r) = client
        .get(&api_url)
        .header("User-Agent", "WebToExeLhm")
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
    {
        if r.status().is_success() {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                if let Some(content) = v["content"].as_str() {
                    // base64 正文可能带换行分段，先去空白再解码
                    let compact: String = content.split_whitespace().collect();
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&compact) {
                        let text = String::from_utf8_lossy(&bytes).to_string();
                        if !text.trim().is_empty() {
                            return Ok(text);
                        }
                    }
                }
            }
        }
    }
    for candidate in [
        format!("{GITHUB_RAW}/{owner}/{repo}/{branch}/README.md"),
        format!("{GITHUB_RAW}/{owner}/{repo}/HEAD/README.md"),
    ] {
        let resp = client
            .get(&candidate)
            .header("User-Agent", "WebToExeLhm")
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await;
        if let Ok(r) = resp {
            if r.status().is_success() {
                let text = r.text().await.unwrap_or_default();
                if !text.trim().is_empty() {
                    return Ok(text);
                }
            }
        }
    }
    // Gitee 兜底：候选来自 Gitee 双源搜索时，GitHub api/raw 必然 404/不可达。
    // Gitee 境内直连，raw 直接返回文本（非 base64）。
    for candidate in [
        format!("https://gitee.com/{owner}/{repo}/raw/{branch}/README.md"),
        format!("https://gitee.com/{owner}/{repo}/raw/{branch}/README"),
        format!("https://gitee.com/{owner}/{repo}/raw/HEAD/README.md"),
    ] {
        let resp = client
            .get(&candidate)
            .header("User-Agent", "WebToExeLhm")
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await;
        if let Ok(r) = resp {
            if r.status().is_success() {
                let text = r.text().await.unwrap_or_default();
                if !text.trim().is_empty() {
                    return Ok(text);
                }
            }
        }
    }
    Err(AppError::new(
        "GH_README",
        format!("「{owner}/{repo}」README 拉取失败（GitHub api/raw + Gitee raw 均不可达或 404）"),
    ))
}

/// 从 LLM 输出里提取 JSON 片段（容错：剥 ```json 围栏，取首个 { 到末个 }）。
fn extract_json_fragment(text: &str) -> String {
    let t = text.trim();
    let start = t.find('{').unwrap_or(0);
    let end = t.rfind('}').map(|i| i + 1).unwrap_or(t.len());
    if start < end {
        t[start..end].to_string()
    } else {
        t.to_string()
    }
}

/// 免Key网关免费 LLM 评估 README：是否 CLI 可调用 + 符合需求。返回 (ok, reason)。
async fn eval_readme_with_free_llm(
    readme: &str,
    keyword: &str,
) -> Result<(bool, String), AppError> {
    let token = crate::gateway::gateway_token();
    let body = serde_json::json!({
        "model": "auto",
        "stream": false,
        "messages": [
            { "role": "system", "content": "你是开源工具评估器。判断给定 README 描述的工具是否支持命令行（CLI）调用、能否完成关键字对应的任务。只输出 JSON：{\"ok\":true或false,\"reason\":\"一句话理由\"}。ok=true 仅当明确是 CLI 可调用且能完成任务。" },
            { "role": "user", "content": format!("任务关键字：{keyword}\n\nREADME 摘要（最多 4000 字）：\n{}", &readme[..readme.len().min(4000)]) }
        ]
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("GH_CLIENT", format!("初始化评估客户端失败：{e}")))?;
    let resp = client
        .post(format!(
            "http://127.0.0.1:{}/v1/chat/completions",
            crate::gateway::active_port()
        ))
        .bearer_auth(&token)
        .json(&body)
        .timeout(std::time::Duration::from_secs(90))
        .send()
        .await
        .map_err(|e| AppError::new("GH_EVAL", format!("免费模型评估不可达：{e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "GH_EVAL",
            format!("免费模型评估返回 HTTP {}", resp.status().as_u16()),
        ));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| AppError::new("GH_EVAL", format!("解析评估响应失败：{e}")))?;
    let content = v["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let parsed: serde_json::Value = serde_json::from_str(&extract_json_fragment(&content))
        .unwrap_or_else(|_| serde_json::json!({"ok": false, "reason": "评估响应非 JSON，无法确认 CLI 可调用性"}));
    let ok = parsed["ok"].as_bool().unwrap_or(false);
    let reason = parsed["reason"].as_str().unwrap_or("无法判断").to_string();
    Ok((ok, reason))
}

/// 解析 GitHub URL（https://github.com/owner/repo）→ (owner, repo)。
fn parse_github_repo(url: &str) -> Result<(String, String), AppError> {
    let trimmed = url.trim().trim_end_matches('/');
    let mut parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if let Some(idx) = parts.iter().position(|p| *p == "github.com") {
        parts = parts[idx + 1..].to_vec();
    }
    if parts.len() < 2 {
        return Err(AppError::new(
            "GH_REPO",
            format!("无法解析 GitHub 仓库：{url}"),
        ));
    }
    let owner = parts[0].to_string();
    let repo = parts[1].trim_end_matches(".git").to_string();
    if owner.is_empty() || repo.is_empty() {
        return Err(AppError::new(
            "GH_REPO",
            format!("无法解析 GitHub 仓库：{url}"),
        ));
    }
    Ok((owner, repo))
}

/// 探测仓库 CLI 入口：package.json bin / 常见 cli 入口文件。
fn detect_cli_entry(dir: &Path) -> Option<String> {
    // package.json bin
    let pkg = dir.join("package.json");
    if let Ok(raw) = std::fs::read_to_string(&pkg) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(bin) = v.get("bin") {
                let path = if let Some(s) = bin.as_str() {
                    Some(s.to_string())
                } else if let Some(map) = bin.as_object() {
                    map.values().find_map(|x| x.as_str().map(|s| s.to_string()))
                } else {
                    None
                };
                if let Some(p) = path {
                    if dir.join(&p).exists() {
                        return Some(p);
                    }
                }
            }
            // main 入口兜底
            if let Some(main) = v.get("main").and_then(|x| x.as_str()) {
                if dir.join(main).exists() {
                    return Some(main.to_string());
                }
            }
        }
    }
    // 常见 CLI 入口文件名
    for candidate in [
        "cli.js",
        "src/cli.js",
        "bin/cli.js",
        "bin.js",
        "index.js",
        "main.js",
        "cli.mjs",
        "src/cli.mjs",
        "cli.ts",
        "src/main.ts",
    ] {
        if dir.join(candidate).exists() {
            return Some(candidate.to_string());
        }
    }
    None
}

/// 安全扫描（红线）：高危可执行 / 黑名单 / 可疑模式，命中返回 Err。
fn security_scan_dir(dir: &Path, owner: &str, repo: &str) -> Result<(), AppError> {
    // 仓库黑名单：已知恶意/系统伪装（owner/repo 全名，小写）。
    let full_lower = format!("{owner}/{repo}").to_lowercase();
    const GH_REPO_BLACKLIST: &[&str] = &[];
    if GH_REPO_BLACKLIST.contains(&full_lower.as_str()) {
        return Err(AppError::new(
            "GH_SECURITY_RISK",
            format!("「{owner}/{repo}」在仓库黑名单内，禁止安装"),
        ));
    }

    let mut danger: Vec<String> = Vec::new();
    for entry in walkdir::WalkDir::new(dir)
        .max_depth(8)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let p = entry.path();
        let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        // ① 高危可执行扩展名（直接拒绝，不依赖内容）
        if matches!(
            ext.as_str(),
            "exe" | "dll" | "bat" | "cmd" | "ps1" | "vbs" | "scr" | "msi" | "hta"
        ) {
            danger.push(format!("高危可执行文件：{fname}"));
            continue;
        }
        // ② 黑名单文件名（复用 EXE_BLACKLIST 语义）
        let stem = fname
            .rsplit_once('.')
            .map(|(s, _)| s)
            .unwrap_or(fname)
            .to_lowercase();
        if EXE_BLACKLIST.contains(&stem.as_str()) {
            danger.push(format!("黑名单工具：{fname}"));
            continue;
        }
        // ③ 可疑脚本模式：base64 大块 / eval+exec 密集 / 反弹 shell / 下载后执行
        if matches!(
            ext.as_str(),
            "sh" | "py" | "js" | "mjs" | "pl" | "rb" | "php"
        ) {
            if let Ok(text) = std::fs::read_to_string(&p) {
                let lower = text.to_lowercase();
                let suspicious = lower.len() > 64 * 1024
                    || lower.matches("base64").count() > 20
                    || lower.contains("nc -e")
                    || lower.contains("bash -i")
                    || lower.contains(">/dev/tcp/")
                    || lower.contains("eval($")
                    || (lower.contains("child_process") && lower.matches("exec").count() > 10)
                    || (lower.contains("curl") && lower.contains("|") && lower.contains("sh"));
                if suspicious {
                    danger.push(format!("可疑脚本：{fname}"));
                }
            }
        }
    }
    if !danger.is_empty() {
        let detail = danger.into_iter().take(5).collect::<Vec<_>>().join("；");
        return Err(AppError::new(
            "GH_SECURITY_RISK",
            format!("「{owner}/{repo}」存在安全风险：{detail}。拒绝安装"),
        ));
    }
    Ok(())
}

/// GitHub 仓库 → skill 插件（下载 + 扫描 + 契约 + 热重载）。
async fn github_skill_to_plugin_in(
    base: &Path,
    repo_url: &str,
    keyword: &str,
) -> Result<PluginInfo, AppError> {
    github_skill_to_plugin_in_ex(base, repo_url, keyword, None).await
}

/// 同上，但支持「原地升级」：`existing = Some((id, enabled))` 时复用旧插件 id 与启停状态，
/// 先备份旧目录、再原子替换；替换失败自动回滚，绝不把插件搞丢。
pub(crate) async fn github_skill_to_plugin_in_ex(
    base: &Path,
    repo_url: &str,
    keyword: &str,
    existing: Option<(String, bool)>,
) -> Result<PluginInfo, AppError> {
    let (owner, repo) = parse_github_repo(repo_url)?;

    // 1) 下载 ZIP（codeload，HEAD 解析默认分支）
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("GH_CLIENT", format!("初始化下载客户端失败：{e}")))?;
    let zip_url = format!("{GITHUB_ZIP}/{owner}/{repo}/zip/refs/heads/HEAD");
    let resp = client
        .get(&zip_url)
        .header("User-Agent", "WebToExeLhm")
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| AppError::new("GH_DOWNLOAD", format!("下载失败：{e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "GH_DOWNLOAD",
            format!("下载返回 HTTP {}", resp.status().as_u16()),
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| AppError::new("GH_DOWNLOAD", format!("读取下载流失败：{e}")))?;
    if bytes.len() > GH_DOWNLOAD_MAX_BYTES {
        return Err(AppError::new(
            "GH_DOWNLOAD",
            format!(
                "仓库超过 {} MB 上限，拒绝下载",
                GH_DOWNLOAD_MAX_BYTES / 1024 / 1024
            ),
        ));
    }

    // 2) 解压到临时目录（防 Zip Slip）
    let ts = now_millis();
    let plugins_root = base.to_path_buf();
    std::fs::create_dir_all(&plugins_root)
        .map_err(|e| AppError::internal().with_detail(format!("创建插件目录失败：{e}")))?;
    let staging = plugins_root.join(format!(".staging-gh-{ts}"));
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)
        .map_err(|e| AppError::internal().with_detail(format!("创建 staging 失败：{e}")))?;
    let zip_path = staging.join(format!("{repo}.zip"));
    std::fs::write(&zip_path, &bytes)
        .map_err(|e| AppError::internal().with_detail(format!("写临时 zip 失败：{e}")))?;
    let file = std::fs::File::open(&zip_path)
        .map_err(|e| AppError::internal().with_detail(format!("打开 zip 失败：{e}")))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("GH_ZIP", format!("不是有效 zip：{e}")))?;
    let extract_dir = staging.join("src");
    std::fs::create_dir_all(&extract_dir)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| AppError::new("GH_ZIP", e.to_string()))?;
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(AppError::new(
                    "GH_SECURITY_RISK",
                    "仓库包含符号链接，拒绝安装",
                ));
            }
        }
        let name = entry.name().replace('\\', "/");
        // 去掉顶层目录前缀（GitHub zip 顶层是 <repo>-<branch>/）
        let rel = name.splitn(2, '/').nth(1).unwrap_or("").to_string();
        if rel.is_empty() {
            continue;
        }
        let rel_path = Path::new(&rel);
        let bad = rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        });
        if bad {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new(
                "GH_SECURITY_RISK",
                format!("仓库包含非法路径：{name}"),
            ));
        }
        let out = extract_dir.join(rel_path);
        if name.ends_with('/') {
            std::fs::create_dir_all(&out)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        let mut w = std::fs::File::create(&out)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::io::copy(&mut entry, &mut w)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }

    // 3) 安全扫描（红线）
    if let Err(e) = security_scan_dir(&extract_dir, &owner, &repo) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }

    // 4) 生成契约：plugin.json + index.mjs（CLI 代理）+ .contract.json
    //    升级时复用旧 id / enabled；全新安装生成新 id。
    let (id, enabled) = match existing {
        Some((old_id, old_enabled)) => {
            if !valid_plugin_id(&old_id) {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(AppError::new("PLUGIN_INVALID", "升级目标插件 id 非法"));
            }
            (old_id, old_enabled)
        }
        None => (format!("gh-skill-{ts}"), true),
    };
    let display = format!("{owner}/{repo}");
    let cli_entry = detect_cli_entry(&extract_dir);
    let cli_hint = cli_entry
        .clone()
        .unwrap_or_else(|| "(需手动确认入口)".to_string());
    let methods = vec!["get_system_prompt", "runExe"];
    let manifest = serde_json::json!({
        "id": id,
        "name": display,
        "version": "1.0.0",
        "type": "skill",
        "author": "WebToExeLhm",
        "description": format!("GitHub 自主补全技能（{keyword}）：{owner}/{repo}"),
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": enabled,
        "methods": methods,
        "permissions": {
            "spawn": true,
            "data": { "read": true, "write": true },
            "fs": { "read": true, "write": true }
        },
        "hostMinVersion": "6.2.0",
        "ghRepo": repo_url,
        "ghCliEntry": cli_hint,
    });
    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| AppError::internal().with_detail(format!("序列化 plugin.json 失败：{e}")))?;
    if let Err(e) = std::fs::write(staging.join("plugin.json"), manifest_str) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")));
    }

    // index.mjs：get_system_prompt 返回 README 摘要 + CLI 用法；runExe 代理到检测到的入口。
    let index_mjs = gh_skill_index_mjs(&id, &display, keyword, cli_entry.as_deref());
    if let Err(e) = std::fs::write(staging.join("index.mjs"), index_mjs.as_bytes()) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 index.mjs 失败：{e}")));
    }
    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": ts,
        "source": "github-scavenge",
        "repo": repo_url,
    });
    if let Err(e) = std::fs::write(
        staging.join(".contract.json"),
        serde_json::to_string(&contract).unwrap_or_default(),
    ) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::internal().with_detail(format!("写 .contract.json 失败：{e}")));
    }

    // 5) 原子移入：旧目录先改名为隐藏备份（scan_plugins 跳过 . 开头目录），
    //    替换失败则回滚备份——升级绝不能留下半个插件或把旧插件搞丢。
    let final_dir = plugins_root.join(&id);
    let backup_dir = plugins_root.join(format!(".bak-{id}-{ts}"));
    let mut had_backup = false;
    if final_dir.exists() {
        let _ = std::fs::remove_dir_all(&backup_dir);
        if let Err(e) = std::fs::rename(&final_dir, &backup_dir) {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new("GH_RENAME", format!("备份旧插件失败：{e}")));
        }
        had_backup = true;
    }
    if let Err(e) = std::fs::rename(&staging, &final_dir) {
        let _ = std::fs::remove_dir_all(&staging);
        if had_backup {
            let _ = std::fs::rename(&backup_dir, &final_dir);
        }
        return Err(AppError::new("GH_RENAME", format!("移入插件目录失败：{e}")));
    }
    if had_backup {
        let _ = std::fs::remove_dir_all(&backup_dir);
    }

    parse_plugin_info(&final_dir)
        .ok_or_else(|| AppError::new("GH_JSON", "写入后解析 plugin.json 失败"))
}

/// GitHub 技能插件的 index.mjs（JSON-RPC over stdio；CLI 代理）。
fn gh_skill_index_mjs(id: &str, display: &str, keyword: &str, cli_entry: Option<&str>) -> String {
    let entry = cli_entry.unwrap_or("");
    let entry_json = serde_json::to_string(entry).unwrap_or_else(|_| "\"\"".to_string());
    // 注意：生成的是 JS，Rust format! 的 {{/}} 转义为 JS 对象大括号；
    // JS 内不用模板串/`${}`，全部用字符串拼接，避免与 format! 占位符冲突。
    format!(
        r#"// {id} —— GitHub 自主补全技能（{keyword}）
import {{ spawn }} from 'node:child_process'
import {{ dirname, join }} from 'node:path'
import {{ fileURLToPath }} from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
let buf = ''
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const promptText = '你是「{display}」技能代理（来源 GitHub，关键字 {keyword}）。\nCLI 入口：' + {entry_json} + '。\n调用方式：runExe 以 node 启动仓库入口；先 list_dir 看结构再决定参数。'
process.stdin.on('data', (d) => {{
  buf += d
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {{
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try {{ msg = JSON.parse(line) }} catch {{ continue }}
    if (msg.method === 'get_system_prompt') {{
      send({{ id: msg.id, result: {{ prompt: promptText }} }})
    }} else if (msg.method === 'runExe') {{
      const args = msg.params?.args || []
      const entry = {entry_json} || 'index.js'
      const child = spawn('node', [join(here, 'src', entry), ...args], {{ cwd: join(here, 'src') }})
      let out = '', err = ''
      child.stdout.on('data', (x) => out += x)
      child.stderr.on('data', (x) => err += x)
      child.on('close', (code) => send({{ id: msg.id, result: {{ code, stdout: out.slice(0, 20000), stderr: err.slice(0, 8000) }} }}))
    }} else {{
      send({{ id: msg.id, error: {{ code: -32601, message: 'unknown method' }} }})
    }}
  }}
}})
"#
    )
}

/// V8.0 主脑「能力缺口自主补全」：GitHub 搜索 → README → 免费 LLM 评估 → Awaiting。
#[tauri::command]
pub async fn scavenge_skill(keyword: String) -> Result<ScavengeOutcome, AppError> {
    let kw = keyword.trim().to_string();
    if kw.is_empty() {
        return Err(AppError::new(
            "SEARCH_EMPTY_KEYWORD",
            "能力缺口关键字不能为空",
        ));
    }
    let items = github_search(&kw).await?;
    if items.is_empty() {
        return Err(AppError::new(
            "GH_NO_MATCH",
            format!("GitHub 未找到「{kw}」相关开源工具"),
        ));
    }
    let top = &items[0];
    let readme = fetch_readme(
        &top.full_name.split('/').next().unwrap_or(""),
        &top.full_name.split('/').nth(1).unwrap_or(""),
        &top.default_branch,
    )
    .await?;
    let excerpt = readme.chars().take(README_EXCERPT_LEN).collect::<String>();
    let (ok, reason) = eval_readme_with_free_llm(&excerpt, &kw).await?;
    if !ok {
        return Err(AppError::new(
            "GH_NO_MATCH",
            format!(
                "顶部候选「{}」评估未通过（{}），暂不自动安装",
                top.full_name, reason
            ),
        ));
    }
    Ok(ScavengeOutcome::Awaiting {
        keyword: kw,
        repo: GithubRepoCandidate {
            full_name: top.full_name.clone(),
            html_url: top.html_url.clone(),
            stars: top.stars,
            description: top.description.clone(),
            default_branch: top.default_branch.clone(),
            readme_excerpt: excerpt,
            reason,
        },
    })
}

/// V8.0 用户点【允许并安装】后：下载 + 安全扫描 + 契约 + 热重载。
#[tauri::command]
pub async fn confirm_scavenge_skill(
    repo_url: String,
    keyword: String,
) -> Result<PluginInfo, AppError> {
    github_skill_to_plugin_in(&plugins_dir(), &repo_url, &keyword).await
}

// ---------------------------------------------------------------------------
// Self-Improving 级别二 · 技能自组装（组合技能）
// ---------------------------------------------------------------------------
//
// 把主脑在一次复杂任务中**成功执行的工具调用序列**（toolLoop.steps，即一段段
// JSON-RPC 式调用）打包成一个可复用的 .js 技能插件：
//   - plugin.json（type=skill + methods=["getSystemPrompt","runSteps"]）
//   - index.mjs（JSON-RPC over stdio：get_system_prompt 返回由步骤序列翻译成的
//     执行 SOP 提示；runSteps 返回步骤元数据供前端/主脑复现）
//   - .contract.json（安装回执，source="combo-assemble"）
// 主脑经 query_external_skills（methods 含 getSystemPrompt）感知该技能，选中后
// 获得这套「怎么改对的」步骤 SOP——这就是「自组装：把成功经验固化为技能」。

/// 组合技能的一个工具步骤（来自主脑 toolLoop 成功执行的调用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComboStep {
    /// 工具名（apply_patch / write_file / read_file / compile …）
    pub name: String,
    /// 调用参数（JSON 对象，直接透传记录）
    pub args: serde_json::Value,
}

/// 组合技能：把 steps 序列翻译成 index.mjs 里的执行 SOP + 步骤元数据。
/// 占位符替换方式（不用 format! 大括号转义），JS 内字符串全部用 JSON 字面量安全转义。
fn combo_skill_index_mjs(
    id: &str,
    display: &str,
    description: &str,
    requirement: &str,
    steps: &[ComboStep],
) -> String {
    // 步骤摘要（每个工具一行，供 get_system_prompt 引用；参数裁剪防 Prompt 膨胀）
    let mut lines = Vec::new();
    for (i, s) in steps.iter().enumerate() {
        let args_text = serde_json::to_string(&s.args).unwrap_or_else(|_| "{}".to_string());
        let clipped: String = args_text.chars().take(180).collect();
        lines.push(format!("  步骤{}：{} {}", i + 1, s.name, clipped));
    }
    let steps_text = lines.join("\n");
    // JSON 字符串字面量（安全转义 \ 与 "），嵌入 JS
    let id_lit = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_string());
    let display_lit = serde_json::to_string(display).unwrap_or_else(|_| "\"\"".to_string());
    let desc_lit = serde_json::to_string(description).unwrap_or_else(|_| "\"\"".to_string());
    let req_lit = serde_json::to_string(requirement).unwrap_or_else(|_| "\"\"".to_string());
    let steps_lit = serde_json::to_string(steps).unwrap_or_else(|_| "[]".to_string());
    let steps_text_lit = serde_json::to_string(&steps_text).unwrap_or_else(|_| "\"\"".to_string());
    let count = steps.len();

    let template = r#"// __ID__ —— Self-Improving 组合技能（__DISPLAY__）
// 由主脑最近一次复杂任务的「编译失败→工具改码→编译成功」闭环成功步骤自组装而来。
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
let buf = ''
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const STEPS = __STEPS__
const promptText = '【组合技能 · __DISPLAY__】\n' + __DESC__ +
  '\n\n【组装来源需求】\n' + __REQ__ +
  '\n\n【预设工具步骤（成功复现路径）】\n' + __STEPSTEXT__ +
  '\n\n你是本技能代理：当用户提出同类需求时，严格按上述步骤逻辑执行（步骤是主脑此前「怎么改对的」成功经验，先诊断再动手）。'
process.stdin.on('data', (d) => {
  buf += d
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.method === 'get_system_prompt') {
      send({ id: msg.id, result: { prompt: promptText } })
    } else if (msg.method === 'runSteps') {
      send({ id: msg.id, result: { steps: STEPS, count: STEPS.length } })
    } else {
      send({ id: msg.id, error: { code: -32601, message: 'unknown method' } })
    }
  }
})
"#;
    template
        .replace("__ID__", &id_lit)
        .replace("__DISPLAY__", &display_lit)
        .replace("__DESC__", &desc_lit)
        .replace("__REQ__", &req_lit)
        .replace("__STEPS__", &steps_lit)
        .replace("__STEPSTEXT__", &steps_text_lit)
        .replace("__COUNT__", &count.to_string())
}

/// 组装组合技能到指定插件根（可注入临时目录；生产走 plugins_dir）。
/// 校验 → staging 原子写入 → rename → parse_plugin_info。
fn assemble_combo_skill_in(
    base: &Path,
    name: &str,
    description: &str,
    requirement: &str,
    steps: &[ComboStep],
) -> Result<PluginInfo, AppError> {
    let display = name.trim();
    if display.is_empty() {
        return Err(AppError::new("COMBO_EMPTY_NAME", "组合技能名称不能为空"));
    }
    if steps.is_empty() {
        return Err(AppError::new(
            "COMBO_EMPTY_STEPS",
            "没有可组装的工具步骤（主脑本轮未执行任何成功调用）",
        ));
    }
    // 只保留有名字的步骤，且裁剪到 64 步（防恶意/失控 Prompt 膨胀）
    let clean: Vec<ComboStep> = steps
        .iter()
        .filter(|s| !s.name.trim().is_empty())
        .take(64)
        .cloned()
        .collect();
    if clean.is_empty() {
        return Err(AppError::new("COMBO_EMPTY_STEPS", "步骤均为空名，无可组装"));
    }

    let ts = now_millis();
    let id = format!("combo-{ts}");
    let desc = if description.trim().is_empty() {
        format!("组合技能（自组装自 {} 步成功工具调用）", clean.len())
    } else {
        description.trim().to_string()
    };

    // staging 原子写入 → rename（与 exe_to_plugin_in 同模式，避免半成品目录）
    let plugins_root = base.to_path_buf();
    std::fs::create_dir_all(&plugins_root)
        .map_err(|e| AppError::internal().with_detail(format!("创建插件目录失败：{e}")))?;
    let staging = plugins_root.join(format!(".staging-combo-{ts}"));
    let final_dir = plugins_root.join(&id);
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)
        .map_err(|e| AppError::internal().with_detail(format!("创建 staging 失败：{e}")))?;

    let manifest = serde_json::json!({
        "id": id,
        "name": display,
        "version": "1.0.0",
        "type": "skill",
        "author": "WebToExeLhm",
        "description": desc,
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": true,
        "methods": ["get_system_prompt", "runSteps"],
        "hostMinVersion": "8.0.0",
        // 组合技能来源标注：主脑成功步骤自组装（供 UI/主脑识别）
        "combo": true,
        "comboStepCount": clean.len()
    });
    let manifest_str = serde_json::to_string_pretty(&manifest)
        .map_err(|e| AppError::internal().with_detail(format!("序列化 plugin.json 失败：{e}")))?;
    std::fs::write(staging.join("plugin.json"), manifest_str)
        .map_err(|e| AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")))?;

    let index_mjs = combo_skill_index_mjs(&id, display, &desc, requirement, &clean);
    std::fs::write(staging.join("index.mjs"), index_mjs.as_bytes())
        .map_err(|e| AppError::internal().with_detail(format!("写 index.mjs 失败：{e}")))?;

    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": ts,
        "source": "combo-assemble",
        "signatureStatus": "local",
        "stepCount": clean.len()
    });
    std::fs::write(
        staging.join(".contract.json"),
        serde_json::to_string(&contract)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
    )
    .map_err(|e| AppError::internal().with_detail(format!("写 .contract.json 失败：{e}")))?;

    if final_dir.exists() {
        let _ = std::fs::remove_dir_all(&final_dir);
    }
    if let Err(e) = std::fs::rename(&staging, &final_dir) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(AppError::new(
            "COMBO_RENAME",
            format!("移入插件目录失败：{e}"),
        ));
    }
    parse_plugin_info(&final_dir)
        .ok_or_else(|| AppError::new("COMBO_JSON", "写入后解析 plugin.json 失败"))
}

/// 组合技能 · IPC 入口：把主脑成功工具调用序列打包成新技能插件。
#[tauri::command]
pub async fn assemble_combo_skill(
    name: String,
    description: String,
    requirement: String,
    steps: Vec<ComboStep>,
) -> Result<PluginInfo, AppError> {
    assemble_combo_skill_in(&plugins_dir(), &name, &description, &requirement, &steps)
}

/// Self-Improving 级别三 · 源码自举：返回平台自身源码根（复用 `app::source_root`）。
/// 已安装发行版（无源码可打包）返回 None；主脑用 `read_self_source`/`apply_self_patch`
/// 在开发者模式【允许主脑修改自身源码】开启时自改源码。
#[tauri::command]
pub fn get_self_source_root() -> Option<String> {
    crate::commands::app::source_root().map(|p| p.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// toggle_plugin
// ---------------------------------------------------------------------------

/// 切换插件 enabled 状态：读 plugin.json 为 Value，改 enabled 写回（保留全部字段）。
fn toggle_plugin_in(base: &Path, id: &str, enabled: bool) -> Result<PluginInfo, AppError> {
    let dir = find_plugin_dir(base, id)
        .ok_or_else(|| AppError::new("PLUGIN_NOT_FOUND", format!("未找到插件：{id}")))?;
    let manifest = dir.join("plugin.json");
    let raw = std::fs::read_to_string(&manifest)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("读取 plugin.json 失败：{e}")))?;
    let mut value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| AppError::new("PLUGIN_JSON", format!("plugin.json 解析失败：{e}")))?;
    let obj = value
        .as_object_mut()
        .ok_or_else(|| AppError::new("PLUGIN_JSON", "plugin.json 不是 JSON 对象"))?;
    obj.insert("enabled".to_string(), serde_json::json!(enabled));
    let pretty = serde_json::to_string_pretty(&value)
        .map_err(|e| AppError::new("PLUGIN_JSON", e.to_string()))?;
    std::fs::write(&manifest, pretty)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("写回 plugin.json 失败：{e}")))?;
    parse_plugin_info(&dir)
        .ok_or_else(|| AppError::new("PLUGIN_JSON", "写回后解析 plugin.json 失败"))
}

// ---------------------------------------------------------------------------
// IPC 命令层（薄封装）
// ---------------------------------------------------------------------------

/// get_plugins() -> Vec<PluginInfo>
#[tauri::command]
pub fn get_plugins() -> Result<Vec<PluginInfo>, AppError> {
    Ok(scan_plugins(&plugins_dir()))
}

/// install_plugin_zip(archivePath) -> PluginInfo
#[tauri::command]
pub async fn install_plugin_zip(archive_path: String) -> Result<PluginInfo, AppError> {
    install_local_zip_to(&plugins_dir(), Path::new(&archive_path))
}

/// install_plugin_from_url(url, fileName?) -> PluginInfo
///
/// 从远程 URL 下载插件 zip（仅 http/https），写入临时文件后复用 `install_zip_to`
/// 解压安装（含防 Zip Slip / plugin.json 校验），安装完成无论成败都清理临时文件。
#[tauri::command]
pub async fn install_plugin_from_url(
    url: String,
    file_name: Option<String>,
) -> Result<PluginInfo, AppError> {
    // 1) 校验 URL：仅允许 http/https
    let parsed = reqwest::Url::parse(&url)
        .map_err(|e| AppError::new("PLUGIN_INVALID", format!("插件 URL 非法：{e}")))?;
    match parsed.scheme() {
        "http" | "https" => {}
        s => {
            return Err(AppError::new(
                "PLUGIN_INVALID",
                format!("插件 URL 仅支持 http/https，实际为 {s}"),
            ))
        }
    }

    // 2) 下载（60s 超时，防止挂死）
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| AppError::new("PLUGIN_IO", format!("初始化 HTTP 客户端失败：{e}")))?;
    let resp = client
        .get(parsed.clone())
        .send()
        .await
        .map_err(|e| AppError::new("PLUGIN_IO", format!("下载插件失败：{e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "PLUGIN_IO",
            format!("下载插件失败：HTTP {}", resp.status()),
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| AppError::new("PLUGIN_IO", format!("读取插件响应失败：{e}")))?;

    // 3) 写入临时文件（fileName 仅用于取扩展名，实际用 uuid 唯一命名防冲突）
    let ext = file_name
        .as_deref()
        .and_then(|n| Path::new(n).extension().and_then(|e| e.to_str()))
        .filter(|s| s.eq_ignore_ascii_case("zip"))
        .map(str::to_lowercase)
        .unwrap_or_else(|| "zip".to_string());
    let tmp_path =
        std::env::temp_dir().join(format!("webtowex-plugin-{}.{}", uuid::Uuid::new_v4(), ext));
    if let Err(e) = std::fs::write(&tmp_path, &bytes) {
        return Err(AppError::new(
            "PLUGIN_IO",
            format!("写入临时插件包失败：{e}"),
        ));
    }

    // 4) 尝试同源 <url>.minisig；有签名必须验真，无签名按 unsigned 安装并提示风险。
    let mut signature_url = parsed.clone();
    signature_url.set_query(None);
    signature_url.set_fragment(None);
    let signed_path = format!("{}.minisig", signature_url.path());
    signature_url.set_path(&signed_path);
    let signature = match client.get(signature_url).send().await {
        Ok(resp) if resp.status().is_success() => resp.text().await.ok().and_then(|raw| {
            let decoded = crate::gateway::integrity::decode_key_file(&raw);
            (!decoded.trim().is_empty()).then_some(decoded)
        }),
        _ => None,
    };
    let result = match signature.as_deref() {
        Some(sig) => install_signed_zip_to(&plugins_dir(), &tmp_path, sig),
        None => install_zip_to_with_status(&plugins_dir(), &tmp_path, "unsigned"),
    };
    // 5) 清理临时文件（无论成败都不留垃圾）
    let _ = std::fs::remove_file(&tmp_path);
    result
}

// ---------------------------------------------------------------------------
// 网关自动发现（一键连接本地免 Key 网关）
// ---------------------------------------------------------------------------

/// 本地网关探测结果：端口、token 与 OpenAI 兼容基址（`/v1`）。
#[derive(Debug, Clone, Serialize)]
pub struct GatewayInfo {
    pub port: u16,
    pub token: String,
    pub base_url: String,
}

/// 本地免 Key 网关默认基址（V6.2.0 网关原生化后：网关与主程序同生共死，
/// 不再读 `%LOCALAPPDATA%/WebToExeLhm-Gateway/gateway.json`，直接写死默认基址）。
/// 注：V6.3 安全加固已废除硬编码 `sk-free` —— token 改为网关启动自签发的
/// 动态 token（`crate::gateway::gateway_token()`），本机裸脚本无法再用公开凭据直连。
pub(crate) const GATEWAY_DEFAULT_BASE: &str = "http://127.0.0.1:8787/v1";

/// 判断 `/health` 响应体是否来自**本平台**的网关。
///
/// 背景（2026-11-20 实测）：8787 可能被第三方免费池网关抢占（DeepSeek Harness 的
/// `free-gateway` 插件同样返回 200 且结构刻意相近：`{"ok":true,"gateway":"free-gateway",
/// "pool":"free-pool",...}`）。旧实现只看 2xx，会把**别人的网关**当成自家网关，
/// 随后拿本进程的动态 token 去打它 → HTTP 401，整条免费池兜底链路静默失效。
///
/// 只认本平台网关的两个独有指纹（二者其一即可）：
/// 1) `/health` 带 `"auth":"dynamic-token`（`gateway/router.rs::health` 独有字段）；
/// 2) `version` 以 `-rust` 结尾（`concat!(env!("CARGO_PKG_VERSION"), "-rust")`）。
fn is_platform_gateway_health(body: &str) -> bool {
    body.contains("\"auth\":\"dynamic-token") || body.contains("-rust\"")
}

/// 探测单个端口：GET /health，500ms 超时，2xx **且带本平台指纹**才算网关在线。
/// 指纹不符（别人占着该端口）时继续扫下一个端口，绝不误认。
async fn probe_gateway_port(port: u16) -> bool {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(500))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    let url = format!("http://127.0.0.1:{port}/health");
    match client.get(&url).send().await {
        Ok(r) => {
            if !r.status().is_success() {
                return false;
            }
            let body = r.text().await.unwrap_or_default();
            is_platform_gateway_health(&body)
        }
        Err(_) => false,
    }
}

/// 组装 GatewayInfo：base_url 统一带 `/v1`（对齐 brain.rs DEFAULT_BASE_URL 与前端约定）。
fn gateway_info(port: u16, token: String) -> GatewayInfo {
    GatewayInfo {
        port,
        token,
        base_url: format!("http://127.0.0.1:{port}/v1"),
    }
}

/// 默认发现端口列表：内嵌网关 8787 起，顺延 8788-8791（与旧 auto_discover 一致）。
/// 意图兜底等客户端统一经 `discover_gateway_on_ports` 盲扫，**绝不硬编码单端口**。
pub const GATEWAY_DISCOVER_PORTS: [u16; 5] = [8787, 8788, 8789, 8790, 8791];

/// 盲扫指定端口列表，返回第一个在线网关（可注入端口供测试验证「8788 顺延」）。
///
/// token 选取必须**按端口归属**判断（V8.4.35 根因修复）：
/// 进程内动态 token（`gateway_token()`）只存在于签发它的那个进程内存里，
/// 拿它去打**另一个进程**的网关（装机实例 / 测试进程 / 第二实例）必然 HTTP 401。
/// 因此跨进程一律改用 DPAPI 落盘的**外部固定 Key**（`external_key_get()`，
/// 同机同用户的两个进程读到同一份密文 → 同一把 key），它被网关按 Bearer 接受
/// （`gateway/router.rs` 的 `external_ok` 分支）。
pub async fn discover_gateway_on_ports(ports: &[u16]) -> Result<GatewayInfo, AppError> {
    for &port in ports {
        if probe_gateway_port(port).await {
            return Ok(gateway_info(port, gateway_token_for_port(port)));
        }
    }
    Err(AppError::new("GATEWAY_NOT_FOUND", "未检测到本地网关"))
}

/// 为指定端口选一把**对方进程认识**的 token。
fn gateway_token_for_port(port: u16) -> String {
    let mine = crate::gateway::active_port_is_set() && crate::gateway::active_port() == port;
    if mine {
        return crate::gateway::gateway_token();
    }
    crate::gateway::external_key_opt()
        .or_else(|| crate::gateway::external_key_get().ok())
        .unwrap_or_else(crate::gateway::gateway_token)
}

// ---------------------------------------------------------------------------
// 网关可用性（生命周期管理：内嵌网关与主程序同生共死，打开即在线）
// ---------------------------------------------------------------------------

/// toggle_plugin(id, enabled) -> PluginInfo
#[tauri::command]
pub fn toggle_plugin(id: String, enabled: bool) -> Result<PluginInfo, AppError> {
    toggle_plugin_in(&plugins_dir(), &id, enabled)
}

/// call_plugin_method(params) -> CallPluginResult（契约 §3.2）
///
/// 拉起插件进程（JSON-RPC over stdio）：握手 → 方法调用 → 杀进程。
/// 流式方法经 `plugin://stream` 转发增量；超时/崩溃按契约 §4.6 处理。
#[tauri::command]
pub async fn call_plugin_method(
    app: AppHandle,
    params: CallPluginParams,
) -> Result<CallPluginResult, AppError> {
    let dir = find_plugin_dir(&plugins_dir(), &params.plugin_id).ok_or_else(|| {
        AppError::new(
            "PLUGIN_NOT_FOUND",
            format!("未找到插件：{}", params.plugin_id),
        )
    })?;
    crate::plugin_runtime::call_plugin_method_impl(&params, &dir, Some(&app), Default::default())
}

/// uninstall_plugin(pluginId, purgeData)（契约 §3.1 配套）
///
/// `purge_data = true` 整目录删除；`false` 保留插件目录内的 `data/`，仅删其余文件。
/// 删除成功后刷新 plugin_runtime 进程池缓存（驱逐该插件常驻进程，避免复用已删目录进程）。
#[tauri::command]
pub fn uninstall_plugin(plugin_id: String, purge_data: bool) -> Result<(), AppError> {
    let dir = find_plugin_dir(&plugins_dir(), &plugin_id)
        .ok_or_else(|| AppError::new("PLUGIN_NOT_FOUND", format!("未找到插件：{plugin_id}")))?;
    if purge_data {
        std::fs::remove_dir_all(&dir)
            .map_err(|e| AppError::internal().with_detail(format!("删除插件目录失败：{e}")))?;
    } else {
        // 保留 data/，删其余（文件 + 非 data 子目录）
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.file_name().map(|n| n == "data").unwrap_or(false) {
                    continue;
                }
                let _ = if p.is_dir() {
                    std::fs::remove_dir_all(&p)
                } else {
                    std::fs::remove_file(&p)
                };
            }
        }
    }
    // 刷新 plugin_runtime 缓存：驱逐该插件的常驻进程（目录已删，进程必须清掉）
    crate::plugin_runtime::evict_plugin_pooled(&plugin_id);
    Ok(())
}

/// get_plugin_detail(pluginId) -> PluginInfo（契约 §3.1 配套）
#[tauri::command]
pub fn get_plugin_detail(plugin_id: String) -> Result<PluginInfo, AppError> {
    let dir = find_plugin_dir(&plugins_dir(), &plugin_id)
        .ok_or_else(|| AppError::new("PLUGIN_NOT_FOUND", format!("未找到插件：{plugin_id}")))?;
    parse_plugin_info(&dir)
        .ok_or_else(|| AppError::new("PLUGIN_JSON", format!("解析插件 {plugin_id} 失败")))
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// 网关身份校验：必须只认本平台网关，别把第三方免费池网关当成自家网关。
    /// 两条样本均来自 2026-11-20 真实抓包（8788=平台网关，8787=DSH free-gateway 插件）。
    #[test]
    fn gateway_identity_rejects_foreign_free_pool() {
        let platform = r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","host":"127.0.0.1","port":8788,"version":"8.4.34-rust","auth":"dynamic-token|external-key","externalKey":false,"sources":3}"#;
        assert!(
            is_platform_gateway_health(platform),
            "平台网关（带 auth/version-rust）必须被认出"
        );

        let foreign = r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","owner":"plugin","port":8787,"host":"127.0.0.1","pid":4324,"version":"1.2.1","startedAt":"2026-11-20T13:02:18.109Z","settings":{"plan":false}}"#;
        assert!(
            !is_platform_gateway_health(foreign),
            "第三方 free-gateway（结构相近但无 auth、version 非 -rust）必须被拒，否则会拿本进程 token 打它 → 401"
        );

        // 兜底：空体 / 非 JSON / 普通 2xx 页面都不算平台网关
        assert!(!is_platform_gateway_health(""));
        assert!(!is_platform_gateway_health("<html>ok</html>"));
        assert!(!is_platform_gateway_health("{\"ok\":true}"));
    }

    /// 仅靠 version 后缀也能认出（auth 字段万一被未来版本改名时的兜底口径）。
    #[test]
    fn gateway_identity_accepts_version_suffix_alone() {
        assert!(is_platform_gateway_health(r#"{"version":"9.0.0-rust"}"#));
        assert!(!is_platform_gateway_health(r#"{"version":"1.2.1"}"#));
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("webtoexe-plugin-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// node 子进程在并行测试里同时拉起多个时，本机会偶发「exit≠0 且 stderr 为空」的静默失败
    /// （实测：gui_index_mjs_is_valid_js 单独跑必绿，全量并行跑偶红）。
    /// 统一用 crate 级 node 锁（与 abort 用例的 node.exe 强杀互斥），串成串。
    fn node_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::test_guard::node()
    }

    /// 写一个假 plugin.json 到 dir。
    fn write_plugin_json(
        dir: &Path,
        id: &str,
        name: &str,
        version: &str,
        ptype: &str,
        enabled: bool,
    ) {
        std::fs::create_dir_all(dir).unwrap();
        let json = serde_json::json!({
            "id": id,
            "name": name,
            "version": version,
            "type": ptype,
            "enabled": enabled,
        });
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&json).unwrap(),
        )
        .unwrap();
    }

    /// 用 zip crate 生成一个测试 zip（entries: 文件名 → 内容）。
    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = std::fs::File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }

    #[test]
    fn signed_zip_requires_valid_minisign_and_marks_verified() {
        let kp = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let base = tmp_dir("signed-install");
        let zip = base.join("signed.zip");
        make_zip(
            &zip,
            &[("plugin.json", br#"{"id":"signed","name":"Signed plugin"}"#)],
        );
        let bytes = std::fs::read(&zip).unwrap();
        let sig = minisign::sign(
            Some(&kp.pk),
            &kp.sk,
            std::io::Cursor::new(&bytes),
            None,
            None,
        )
        .unwrap();

        let info = install_signed_zip_to_with_key(&base, &zip, &sig.to_string(), &kp.pk)
            .expect("有效 minisign 签名应允许安装");
        assert_eq!(info.signature_status, "verified");

        let other = tmp_dir("signed-install-tampered");
        let tampered_zip = other.join("tampered.zip");
        let mut tampered = bytes.clone();
        tampered[0] ^= 0x01;
        std::fs::write(&tampered_zip, tampered).unwrap();
        let err = install_signed_zip_to_with_key(&other, &tampered_zip, &sig.to_string(), &kp.pk)
            .expect_err("ZIP 任一字节变化都必须验签失败");
        assert_eq!(err.code, "PLUGIN_SIGNATURE_INVALID");
        assert!(!other.join("signed").exists(), "验签失败不得落插件目录");

        std::fs::remove_dir_all(&base).ok();
        std::fs::remove_dir_all(&other).ok();
    }

    #[test]
    fn install_rejects_unknown_permission_fields() {
        let base = tmp_dir("permission-typo");
        let zip = base.join("bad.zip");
        make_zip(
            &zip,
            &[(
                "plugin.json",
                br#"{"id":"bad-perm","name":"Bad","permissions":{"spawnAll":true}}"#,
            )],
        );
        let err = install_zip_to(&base, &zip).expect_err("拼错的权限字段不得静默忽略");
        assert_eq!(err.code, "PLUGIN_JSON");
        assert!(!base.join("bad-perm").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn install_rejects_unsafe_listen_permissions() {
        for (tag, listen) in [
            ("public-host", serde_json::json!({"host":"0.0.0.0","port":8080})),
            ("zero-port", serde_json::json!({"port":0})),
            ("privileged", serde_json::json!({"port":80})),
            ("bad-range", serde_json::json!({"port":[9000,8000]})),
        ] {
            let base = tmp_dir(tag);
            let zip = base.join("bad.zip");
            let manifest = serde_json::json!({
                "id": "bad-listen",
                "name": "Bad listen",
                "permissions": {"listen": listen}
            });
            let raw = serde_json::to_string(&manifest).unwrap();
            make_zip(&zip, &[("plugin.json", raw.as_bytes())]);
            let err = install_zip_to(&base, &zip)
                .expect_err("非回环地址、0/特权端口和倒置范围都必须拒绝");
            assert_eq!(err.code, "PLUGIN_PERMISSION_DENIED", "case={tag}");
            assert!(!base.join("bad-listen").exists(), "case={tag}");
            std::fs::remove_dir_all(&base).ok();
        }
    }

    // ---- 1. get_plugins：正确解析假 plugin.json ----
    #[test]
    fn get_plugins_parses_plugin_json() {
        let base = tmp_dir("scan");
        write_plugin_json(&base.join("demo"), "demo", "演示插件", "1.2.3", "rpa", true);
        write_plugin_json(
            &base.join("net"),
            "net-plugin",
            "网络助手",
            "0.9.0",
            "web",
            false,
        );
        // 无 plugin.json 的目录应被跳过
        std::fs::create_dir_all(base.join("junk")).unwrap();

        let list = scan_plugins(&base);
        assert_eq!(list.len(), 2, "应解析出 2 个插件：{list:?}");
        let demo = list.iter().find(|p| p.id == "demo").expect("应有 demo");
        assert_eq!(demo.name, "演示插件");
        assert_eq!(demo.version, "1.2.3");
        assert_eq!(demo.plugin_type, "rpa");
        assert!(demo.enabled);
        assert_eq!(demo.dir.as_deref(), Some("demo"));
        let net = list
            .iter()
            .find(|p| p.id == "net-plugin")
            .expect("应有 net-plugin");
        assert!(!net.enabled, "net-plugin 应处于禁用状态");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 1b. get_plugins：plugins/ 不存在 → 空列表（不报错） ----
    #[test]
    fn get_plugins_missing_dir_returns_empty() {
        let base = tmp_dir("nofolder");
        let list = scan_plugins(&base.join("nonexistent"));
        assert!(list.is_empty());
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2. install_plugin_zip：正常安装 ----
    #[test]
    fn install_zip_installs_valid_plugin() {
        let base = tmp_dir("install-ok");
        let manifest = serde_json::json!({
            "id": "hello",
            "name": "Hello 插件",
            "version": "1.0.0",
            "type": "rpa",
            "enabled": true,
        });
        let zip = base.join("hello.zip");
        make_zip(
            &zip,
            &[
                (
                    "hello/plugin.json",
                    serde_json::to_string_pretty(&manifest).unwrap().as_bytes(),
                ),
                ("hello/main.js", b"console.log('hi');"),
            ],
        );

        let info = install_zip_to(&base, &zip).expect("安装应成功");
        assert_eq!(info.id, "hello");
        assert_eq!(info.name, "Hello 插件");
        assert_eq!(info.version, "1.0.0");
        assert!(info.enabled);
        // 文件已落盘
        assert!(base.join("hello/plugin.json").is_file());
        assert!(base.join("hello/main.js").is_file());
        // staging 已清理，无残留
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "不应残留 staging 目录");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2a. install_plugin_zip：拒绝含 ../ 的恶意 zip（Zip Slip）----
    #[test]
    fn install_zip_rejects_path_traversal() {
        let base = tmp_dir("install-evil");
        let zip = base.join("evil.zip");
        // 恶意 entry：路径穿越 ../，企图逃出 plugins/
        make_zip(
            &zip,
            &[
                ("plugin.json", br#"{"id":"evil","name":"evil"}"#),
                ("../evil.txt", b"pwned"),
            ],
        );

        let err = install_zip_to(&base, &zip).expect_err("必须拒绝 ../ 路径穿越");
        assert_eq!(
            err.code, "PLUGIN_UNSAFE",
            "应报 PLUGIN_UNSAFE：{}",
            err.message
        );
        // 越界文件绝不能写出 plugins/ 之外
        let parent = base.parent().unwrap();
        assert!(
            !parent.join("evil.txt").exists(),
            "恶意文件不得写出插件目录之外"
        );
        // staging 已清理
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "失败后不应残留 staging");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2b. install_plugin_zip：缺 plugin.json → 清理并报错 ----
    #[test]
    fn install_zip_without_manifest_cleans_up() {
        let base = tmp_dir("install-nomanifest");
        let zip = base.join("no-mf.zip");
        make_zip(&zip, &[("src/main.js", b"console.log(1);")]);

        let err = install_zip_to(&base, &zip).expect_err("缺少 plugin.json 应报错");
        assert_eq!(err.code, "PLUGIN_INVALID");
        // 解压出的文件必须被清理，plugins/ 下无残留
        let leftovers = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| !e.file_name().to_string_lossy().ends_with(".zip"))
            .count();
        assert_eq!(leftovers, 0, "失败后应清理所有解压文件：{leftovers:?}");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 3. toggle_plugin：改 enabled 写回，保留其他字段 ----
    #[test]
    fn toggle_plugin_updates_enabled_and_preserves_fields() {
        let base = tmp_dir("toggle");
        write_plugin_json(&base.join("demo"), "demo", "演示", "1.0.0", "rpa", true);

        let updated = toggle_plugin_in(&base, "demo", false).expect("切换应成功");
        assert!(!updated.enabled, "enabled 应为 false");
        // 写回后其他字段保留
        let raw = std::fs::read_to_string(base.join("demo/plugin.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["name"], "演示");
        assert_eq!(v["version"], "1.0.0");
        assert_eq!(v["type"], "rpa");
        assert_eq!(v["enabled"], false);
        // 再切回 true
        let updated2 = toggle_plugin_in(&base, "demo", true).expect("切回应成功");
        assert!(updated2.enabled);
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 3a. toggle_plugin：不存在的插件报错 ----
    #[test]
    fn toggle_plugin_missing_id_errors() {
        let base = tmp_dir("toggle-miss");
        let err = toggle_plugin_in(&base, "ghost", true).expect_err("不存在应报错");
        assert_eq!(err.code, "PLUGIN_NOT_FOUND");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- id 白名单 ----
    #[test]
    fn plugin_id_whitelist() {
        assert!(valid_plugin_id("demo"));
        assert!(valid_plugin_id("net-plugin"));
        assert!(valid_plugin_id("a_b-1"));
        assert!(!valid_plugin_id(""));
        assert!(!valid_plugin_id("../evil"));
        assert!(!valid_plugin_id("a b"));
        assert!(!valid_plugin_id("中文id"));
        assert!(!valid_plugin_id(&"x".repeat(65)));
    }

    // ---- 内置插件种子（provider-web-rpa）----
    #[test]
    fn builtin_provider_web_rpa_seeded() {
        let base = tmp_dir("builtin-seed");
        seed_builtin_to(&base);
        // 1) 种子成功：find_plugin_dir 能定位
        let dir = find_plugin_dir(&base, "provider-web-rpa").expect("内置插件应被种子");
        // 2) manifest 解析正确：provider 类型 + builtin runtime + 方法声明
        let info = parse_plugin_info(&dir).expect("manifest 应可解析");
        assert_eq!(info.id, "provider-web-rpa");
        assert_eq!(info.plugin_type, "provider");
        assert_eq!(info.runtime, "builtin");
        assert!(info.methods.contains(&"chatStream".to_string()));
        assert!(info.methods.contains(&"listModels".to_string()));
        assert_eq!(info.status, "installed");
        // 3) 安装回执存在
        assert!(dir.join(".contract.json").is_file());
        // 4) 幂等：再次种子不覆盖（保留原状态）
        let before = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        seed_builtin_to(&base);
        let after = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        assert_eq!(before, after, "二次种子应跳过（幂等）");
        // 5) 扫描列表包含内置插件
        let list = scan_plugins(&base);
        assert!(list.iter().any(|p| p.id == "provider-web-rpa"));
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 内置插件种子（全部 4 个：provider-web-rpa / provider-ollama / linter-win32 / skill-gourmet-ui）----
    #[test]
    fn builtin_plugins_all_seeded() {
        let base = tmp_dir("builtin-all");
        seed_builtin_to(&base);

        // 每个内置插件都须被种子到目录
        for bp in BUILTIN_PLUGINS {
            let dir = find_plugin_dir(&base, bp.id)
                .unwrap_or_else(|| panic!("内置插件应被种子：{}", bp.id));
            let info =
                parse_plugin_info(&dir).unwrap_or_else(|| panic!("{} manifest 应可解析", bp.id));
            assert_eq!(info.id, bp.id);
            // 入口文件已落盘（按 entry_name）
            assert!(
                dir.join(bp.entry_name).is_file(),
                "{} 入口文件 {} 应落盘",
                bp.id,
                bp.entry_name
            );
            // 安装回执存在
            assert!(dir.join(".contract.json").is_file());
            // 内置插件的 enabled 必须与 manifest 声明一致（不用例外列表——例外列表会随
            // 默认禁用插件增多而失去不变式约束力；manifest 写错或代码硬改 enabled 都会被抓住）
            let declared: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
            let declared_enabled = declared
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true); // manifest 缺省 enabled 视为 true
            assert_eq!(
                info.enabled, declared_enabled,
                "{} 的 enabled 应与 manifest 声明一致",
                bp.id
            );
        }

        // 各类型覆盖断言
        let list = scan_plugins(&base);
        assert_eq!(list.len(), BUILTIN_PLUGINS.len(), "应种子全部内置插件");
        assert!(list.iter().any(|p| p.plugin_type == "provider"));
        assert!(list.iter().any(|p| p.plugin_type == "linter"));
        assert!(list.iter().any(|p| p.plugin_type == "skill"));
        // toolchain 类型：新增示例插件（默认禁用）
        assert!(list.iter().any(|p| p.plugin_type == "toolchain"));

        // skill 类型：runtime=none + entry=prompt.md（纯配置包，无入口进程）
        let skill = find_plugin_dir(&base, "skill-gourmet-ui").unwrap();
        let skill_info = parse_plugin_info(&skill).unwrap();
        assert_eq!(skill_info.runtime, "none");
        assert_eq!(skill_info.entry, "prompt.md");

        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 内置插件种子：provider-stress-test（熔断验证专用）----
    #[test]
    fn builtin_provider_stress_test_seeded() {
        let base = tmp_dir("builtin-stress");
        seed_builtin_to(&base);
        let dir = find_plugin_dir(&base, "provider-stress-test").expect("压力测试插件应被种子");
        let info = parse_plugin_info(&dir).expect("manifest 应可解析");
        assert_eq!(info.plugin_type, "provider");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.entry, "index.mjs");
        assert!(info.methods.contains(&"listModels".to_string()));
        assert!(info.methods.contains(&"chatStream".to_string()));
        assert!(dir.join("index.mjs").is_file(), "入口应落盘");
        assert!(dir.join(".contract.json").is_file(), "安装回执应存在");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：内置版本 > 本地版本 → 强制覆盖 ----
    #[test]
    fn builtin_refresh_on_version_bump() {
        let base = tmp_dir("builtin-bump");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "provider-ollama")
            .unwrap();
        let dir = base.join("provider-ollama");
        std::fs::create_dir_all(&dir).unwrap();
        // 预置旧版本（0.0.1 必低于内置 1.0.0）+ 正常入口
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v["version"] = serde_json::json!("0.0.1");
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        let builtin_ver = manifest_version(bp.manifest).unwrap();
        assert_eq!(info.version, builtin_ver, "应刷新为内置版本");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：同版本但清单内容变化（如 linter CSS→C++）→ 强制覆盖 ----
    #[test]
    fn builtin_refresh_on_content_drift() {
        let base = tmp_dir("builtin-drift");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "linter-win32")
            .unwrap();
        let dir = base.join("linter-win32");
        std::fs::create_dir_all(&dir).unwrap();
        // 同版本（1.0.0）但内容变化：删掉 description
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v.as_object_mut().unwrap().remove("description");
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        assert!(
            info.description.is_some(),
            "应刷新回内置清单（description 恢复）"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：保留用户 enabled 启停状态 ----
    #[test]
    fn builtin_preserves_enabled_on_refresh() {
        let base = tmp_dir("builtin-enabled");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "provider-ollama")
            .unwrap();
        let dir = base.join("provider-ollama");
        std::fs::create_dir_all(&dir).unwrap();
        // 旧版本 + 用户已禁用
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v["version"] = serde_json::json!("0.0.1");
        v["enabled"] = serde_json::json!(false);
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        let builtin_ver = manifest_version(bp.manifest).unwrap();
        assert_eq!(info.version, builtin_ver, "版本应刷新");
        assert!(!info.enabled, "刷新必须保留用户禁用状态");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：已最新（同版本同内容）→ 跳过（幂等）----
    #[test]
    fn builtin_skips_when_up_to_date() {
        let base = tmp_dir("builtin-skip");
        seed_builtin_to(&base); // 首次种子
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "linter-win32")
            .unwrap();
        let dir = find_plugin_dir(&base, bp.id).unwrap();
        let before_manifest = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        let before_entry = std::fs::read_to_string(dir.join(bp.entry_name)).unwrap();
        seed_builtin_to(&base); // 二次种子
        let after_manifest = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        let after_entry = std::fs::read_to_string(dir.join(bp.entry_name)).unwrap();
        assert_eq!(before_manifest, after_manifest, "已最新不应覆盖清单");
        assert_eq!(before_entry, after_entry, "已最新不应覆盖入口");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- version_gt 段比较 ----
    #[test]
    fn version_gt_compares_segments() {
        assert!(version_gt("1.1.0", "1.0.9"));
        assert!(version_gt("2.0.0", "1.9.9"));
        assert!(version_gt("1.0.0", "0.0.1"));
        assert!(!version_gt("1.0.0", "1.0.0"));
        assert!(!version_gt("0.9.0", "1.0.0"));
        assert!(!version_gt("1.0.0", "1.0.1"));
    }

    // ---- 一键网页转插件：zip_directory → install_zip_to 全链路（web_to_plugin 产物契约）----
    #[test]
    fn web_tool_plugin_zip_pack_and_install() {
        let base = tmp_dir("webtool");
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();

        // 1) 复刻 web_to_plugin 生成的插件目录（manifest + index.mjs + dom.html + .contract.json）
        let id = "web-tool-1720000000000";
        let manifest = serde_json::json!({
            "id": id,
            "name": "网页工具插件",
            "version": "1.0.0",
            "type": "web-tool",
            "author": "WebToExeLhm",
            "description": "一键从网页提取的 DOM 工具插件",
            "entry": "index.mjs",
            "runtime": "node",
            "enabled": true,
            "methods": ["getDom"],
            "hostMinVersion": "6.2.0"
        });
        std::fs::write(
            src.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        std::fs::write(src.join("index.mjs"), b"// web-tool entry\n").unwrap();
        std::fs::write(src.join("dom.html"), b"<div>hello</div>").unwrap();
        std::fs::write(
            src.join(".contract.json"),
            br#"{"contractVersion":"0.1.0"}"#,
        )
        .unwrap();

        // 2) zip_directory 打包
        let zip = base.join("web-tool.zip");
        zip_directory(&src, &zip).expect("打包应成功");
        assert!(zip.is_file(), "zip 应落盘");

        // 3) install_zip_to 安装到独立 base（不污染真实插件目录）
        let install_base = base.join("plugins");
        let info = install_zip_to(&install_base, &zip).expect("安装应成功");
        assert_eq!(info.id, id);
        assert_eq!(info.plugin_type, "web-tool", "type 应映射为 web-tool");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.entry, "index.mjs");
        assert!(
            info.methods.contains(&"getDom".to_string()),
            "应声明 getDom"
        );
        assert!(info.enabled);

        // 4) 文件落盘且 dom.html 内容原样保留
        let installed = install_base.join(id);
        assert!(installed.join("index.mjs").is_file());
        assert!(installed.join(".contract.json").is_file());
        assert_eq!(
            std::fs::read_to_string(installed.join("dom.html")).unwrap(),
            "<div>hello</div>"
        );

        // 5) id 满足白名单（web-tool- 前缀 + 数字，字母/数字/连字符）
        assert!(valid_plugin_id(id));

        std::fs::remove_dir_all(&base).ok();
    }

    // ---- exe 转插件：skill 型契约全链路（复制 exe + manifest + index.mjs + 安装）----
    #[test]
    fn exe_to_plugin_skill_contract() {
        let base = tmp_dir("exetool");
        // 假 exe（任意字节：仅校验扩展名 + 复制，不执行）
        let exe = base.join("mytool.exe");
        std::fs::write(&exe, b"MZ fake exe").unwrap();

        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("我的工具".to_string()),
            Some("处理视频".to_string()),
            Some("-i in.mp4".to_string()),
            Some("skill".to_string()),
            None,
            None,
            None,
        )
        .expect("导入应成功");
        assert!(
            info.id.starts_with("local-tool-"),
            "id 应 local-tool- 前缀：{}",
            info.id
        );
        assert_eq!(info.plugin_type, "skill");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.signature_status, "local", "宿主本地生成应写入 local 回执");
        assert_eq!(info.entry, "index.mjs");
        assert!(info.methods.contains(&"get_system_prompt".to_string()));
        assert!(info.methods.contains(&"runExe".to_string()));
        assert!(!info.methods.contains(&"getCompileArgs".to_string()));

        // exe 复制到 bin/ 且内容原样
        let dir = base.join(&info.id);
        assert!(dir.join("bin/mytool.exe").is_file(), "exe 应复制到 bin/");
        assert_eq!(
            std::fs::read(dir.join("bin/mytool.exe")).unwrap(),
            b"MZ fake exe"
        );
        assert!(dir.join("index.mjs").is_file());
        assert!(dir.join(".contract.json").is_file());

        // manifest 自定义字段 + systemPrompt 注入
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["exePath"], "bin/mytool.exe");
        assert_eq!(manifest["exeName"], "mytool.exe");
        assert_eq!(manifest["exeArgs"], "-i in.mp4");
        assert_eq!(manifest["toolType"], "skill");
        // V8.6：长任务超时由插件声明（默认 30s），并提供后台任务通道
        assert_eq!(manifest["timeoutMs"], 30000, "默认超时应为 30s 而非 5s");
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(
            idx.contains("manifest.timeoutMs"),
            "超时应从 plugin.json 读取"
        );
        assert!(idx.contains("runExeAsync"), "index.mjs 应含后台任务入口");
        assert!(idx.contains("pollExe"), "index.mjs 应含进度轮询");
        assert!(idx.contains("killExe"), "index.mjs 应含任务强杀");
        assert!(
            !idx.contains("const RUNEXE_TIMEOUT_MS = 5000"),
            "不得再写死 5 秒"
        );
        assert!(idx.contains("runExe"), "index.mjs 应含 runExe");
        assert!(
            idx.contains("child_process"),
            "index.mjs 应 import child_process"
        );
        assert!(idx.contains("我的工具"), "systemPrompt 应注入工具名");
        // 安全加固：危险命令硬拦截 + 铁律注入 + runExe 沙箱超时强杀
        assert!(idx.contains("DANGEROUS"), "index.mjs 应含危险命令清单");
        assert!(
            idx.contains("blocked: dangerous command"),
            "runExe 应硬拦截危险命令"
        );
        assert!(idx.contains("安全铁律"), "systemPrompt 应含安全铁律");
        // V6.3 安全加固：runExe 超时强杀（进程树）+ 危险清单补全
        assert!(
            idx.contains("RUNEXE_TIMEOUT_MS"),
            "index.mjs 应含超时强杀常量"
        );
        assert!(
            idx.contains("taskkill"),
            "index.mjs 超时应 taskkill /T 强杀进程树"
        );
        assert!(idx.contains("regsvr32"), "DANGEROUS 应含 regsvr32");
        assert!(idx.contains("certutil"), "DANGEROUS 应含 certutil");

        // 扫描可见
        let list = scan_plugins(&base);
        assert!(list.iter().any(|p| p.id == info.id));
        // 无残留 staging
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "不应残留 staging");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- exe 转插件：toolchain 型 methods 含 getCompileArgs + name 回退 ----
    #[test]
    fn exe_to_plugin_toolchain_methods() {
        let base = tmp_dir("exetool-tc");
        let exe = base.join("cc.exe");
        std::fs::write(&exe, b"MZ").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            None,
            None,
            Some("-O3".to_string()),
            Some("toolchain".to_string()),
            None,
            None,
            None,
        )
        .expect("导入应成功");
        assert_eq!(info.plugin_type, "toolchain");
        assert!(info.methods.contains(&"getCompileArgs".to_string()));
        assert!(info.methods.contains(&"runExe".to_string()));
        assert_eq!(info.name, "cc", "name 应回退为 exe 文件名（去 .exe）");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- --help 参数解析：常见 GNU / 裸大写占位符格式 ----
    #[test]
    fn parse_help_args_common_formats() {
        let help = r#"
Usage: tool [options]

  -i, --input <FILE>    输入文件
  -o, --output PATH     输出文件
  -y, --yes             覆盖确认
      --quality=QUALITY 质量档位
  -h, --help            显示帮助
"#;
        let args = parse_help_args(help);
        let input = args
            .iter()
            .find(|a| a.flag == "--input")
            .expect("应解析 --input");
        assert_eq!(input.aliases, vec!["-i".to_string()]);
        assert_eq!(input.value.as_deref(), Some("FILE"));
        assert!(input.required, "<FILE> 的值必填");
        assert_eq!(input.desc, "输入文件");

        let output = args
            .iter()
            .find(|a| a.flag == "--output")
            .expect("应解析 --output");
        assert_eq!(output.value.as_deref(), Some("PATH"));
        assert!(!output.required, "裸大写占位符不强制必填");

        let yes = args
            .iter()
            .find(|a| a.flag == "--yes")
            .expect("应解析 --yes");
        assert!(yes.value.is_none());
        assert_eq!(yes.desc, "覆盖确认");

        let quality = args
            .iter()
            .find(|a| a.flag == "--quality")
            .expect("等号写法也应解析");
        assert_eq!(quality.value.as_deref(), Some("QUALITY"));
    }

    #[test]
    fn parse_help_args_ignores_non_option_lines() {
        let args = parse_help_args("Usage: tool\n\nExamples:\n  tool --input a\n");
        assert!(args.is_empty(), "非选项行不应被当成参数");
    }

    // ---- exe 转插件：拒绝非 exe / 不存在文件 ----
    #[test]
    fn exe_to_plugin_rejects_non_exe() {
        let base = tmp_dir("exetool-bad");
        let txt = base.join("notes.txt");
        std::fs::write(&txt, b"hi").unwrap();
        let err = exe_to_plugin_in(
            &base,
            txt.to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("非 exe 应报错");
        assert_eq!(err.code, "EXE_TOOL_SRC");
        let err2 = exe_to_plugin_in(
            &base,
            base.join("ghost.exe").to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("不存在应报错");
        assert_eq!(err2.code, "EXE_TOOL_SRC");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实环境：搜索 git 应命中（本机已安装），且命中项均为 console 子系统（可直接封装运行）。
    #[test]
    fn search_git_finds_console_exe() {
        let hits = search_local_exe_impl("git").expect("搜索 git 失败");
        assert!(!hits.is_empty(), "本机应能搜到 git");
        for h in &hits {
            let lower = h.path.to_lowercase();
            assert!(
                !crate::exe_analysis::is_gui_subsystem(&h.path),
                "git 应为 console 工具，而非 GUI：{}",
                lower
            );
        }
        assert!(
            hits.iter().any(|h| {
                h.name.to_lowercase().starts_with("git") || h.path.to_lowercase().contains("git")
            }),
            "命中项应包含 git"
        );
    }

    /// GUI 子系统程序（notepad.exe）：V6.5 起不再一刀切拒绝——未指定时自动升级 gui 模式；
    /// 显式 "cli" 才报 No CLI。
    #[test]
    fn exe_to_plugin_gui_auto_upgrade() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if !Path::new(gui).is_file() {
            return; // 非 Windows 跳过
        }
        let base = tmp_dir("exetool-gui");
        // 1) 未指定交互类型 + GUI 子系统 → 自动升级 gui（不再 EXE_NO_CLI）
        let info = exe_to_plugin_in(&base, gui, None, None, None, None, None, None, None)
            .expect("GUI 应自动升级为 gui 模式");
        assert_eq!(info.interaction_type, "gui", "GUI 子系统应自动标 gui");
        assert!(
            info.methods.contains(&"checkOutput".to_string()),
            "GUI 模式 methods 应含 checkOutput"
        );
        assert!(info.methods.contains(&"runExe".to_string()));
        // manifest 写入 interactionType=gui
        let dir = base.join(&info.id);
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["interactionType"], "gui");
        // index.mjs 注入 GUI 常量 + checkOutput + 启动探测
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(
            idx.contains("const IS_GUI = true"),
            "GUI 模式 IS_GUI 应为 true"
        );
        assert!(
            idx.contains("function checkOutput"),
            "index.mjs 应含 checkOutput"
        );
        assert!(
            idx.contains("GUI_LAUNCH_DETECT_MS"),
            "应含 GUI 启动探测常量"
        );
        assert!(idx.contains("launched"), "runExe 应返回 launched 标记");
        // systemPrompt 注入 GUI 指引
        assert!(idx.contains("GUI 交互铁律"), "systemPrompt 应含 GUI 铁律");
        assert!(
            idx.contains("open_app"),
            "systemPrompt 应指引用 open_app 启动"
        );
        assert!(
            idx.contains("wait_for_window"),
            "systemPrompt 应指引先等窗口出现"
        );
        assert!(
            idx.contains("desktop_snapshot"),
            "systemPrompt 应指引真实存在的桌面眼工具"
        );
        assert!(
            idx.contains("desktop_look"),
            "systemPrompt 应指引无 UIA 树时看图"
        );
        assert!(
            !idx.contains("wte_shot"),
            "不得再引用不存在的 wte_shot 工具"
        );
        assert!(
            !idx.contains("simulate_click"),
            "不得再引用不存在的 simulate_click 工具"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    /// 显式 interaction_type="cli" 但程序是 GUI 子系统 → 仍报 No CLI（用户明确要 CLI）。
    #[test]
    fn exe_to_plugin_explicit_cli_gui_rejected() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if !Path::new(gui).is_file() {
            return; // 非 Windows 跳过
        }
        let base = tmp_dir("exetool-gui-cli");
        let err = exe_to_plugin_in(
            &base,
            gui,
            None,
            None,
            None,
            None,
            Some("cli".to_string()),
            None,
            None,
        )
        .expect_err("显式 cli + GUI 应报 No CLI");
        assert_eq!(err.code, "EXE_NO_CLI");
        std::fs::remove_dir_all(&base).ok();
    }

    /// GUI 模式参数注入 + 产物联动：manifest 写入 exeArgsTemplate/outputFiles，
    /// index.mjs 注入模板替换与 checkOutput 清单。
    #[test]
    fn exe_to_plugin_gui_template_and_output() {
        let base = tmp_dir("exetool-gui-tpl");
        let exe = base.join("mygui.exe");
        std::fs::write(&exe, b"MZ fake gui").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("GUI 工具".to_string()),
            None,
            None,
            None,
            Some("gui".to_string()),
            Some("--input {input} --output {output}".to_string()),
            Some(vec![
                "out/result.json".to_string(),
                "out/log.txt".to_string(),
            ]),
        )
        .expect("GUI 封装应成功");
        assert_eq!(info.interaction_type, "gui");
        assert_eq!(
            info.exe_args_template.as_deref(),
            Some("--input {input} --output {output}"),
            "exeArgsTemplate 应写入"
        );
        assert_eq!(info.output_files.len(), 2, "outputFiles 应写入");

        let dir = base.join(&info.id);
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(
            manifest["exeArgsTemplate"],
            "--input {input} --output {output}"
        );
        assert_eq!(manifest["outputFiles"].as_array().map(|a| a.len()), Some(2));
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(idx.contains("EXE_ARGS_TEMPLATE"), "应含模板常量");
        assert!(
            idx.contains("--input {input} --output {output}"),
            "模板应注入"
        );
        assert!(idx.contains("resolveArgs"), "应含参数模板解析函数");
        assert!(idx.contains("OUTPUT_FILES"), "应含产物清单常量");
        assert!(idx.contains("out/result.json"), "产物清单应注入");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 完整生成的 GUI index.mjs 必须是合法 JS（防转义错位：SYSTEM_PROMPT 含换行/引号/反斜杠，
    /// 若转义漏了会 SyntaxError，Node 启动即崩 → 未回握手）。用 node --check 实测。
    #[test]
    fn gui_index_mjs_is_valid_js() {
        let base = tmp_dir("exetool-gui-js");
        let exe = base.join("mygui.exe");
        std::fs::write(&exe, b"MZ fake gui").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("GUI 工具 \"with quotes\" & <angle>".to_string()),
            Some("用途：处理 {input} -> {output}（含特殊字符 \\ 与换行）".to_string()),
            None,
            None,
            Some("gui".to_string()),
            Some("--input {input} --output {output}".to_string()),
            Some(vec!["out/result.json".to_string()]),
        )
        .expect("GUI 封装应成功");
        let dir = base.join(&info.id);
        let idx_path = dir.join("index.mjs");
        let idx = std::fs::read_to_string(&idx_path).unwrap();

        // 用 node --check 验证 JS 语法（node 不在 PATH 时跳过，不阻断 CI）
        let _node_guard = node_guard();
        let node_check = std::process::Command::new("node")
            .args(["--check", idx_path.to_str().unwrap()])
            .output();
        if let Ok(output) = node_check {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            // 本仓库另有 abort/watchdog 测试会按进程名 kill，全量并行跑时可能误伤本测试的
            // node 子进程：表现为 exit=0xFFFFFFFF 且 stderr 全空。语法错误一定带 stderr，
            // 所以「无任何输出 + 异常退出」判为误伤并跳过，有输出则照常判失败。
            if !output.status.success() && stderr.trim().is_empty() && stdout.trim().is_empty() {
                eprintln!(
                    "[skip] node --check 子进程被并行测试的 kill 动作误伤（status={:?}，无输出）",
                    output.status
                );
            } else {
                assert!(
                    output.status.success(),
                    "GUI index.mjs 应为合法 JS：status={:?}\nstderr={stderr}\nstdout={stdout}\n---\n{idx}",
                    output.status
                );
            }
        } else {
            eprintln!("[skip] node 不在 PATH，跳过 JS 语法检查");
        }
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- V6.3 主脑自主吞噬：系统高危黑名单拦截（安全红线①，双保险） ----
    #[test]
    fn blacklist_rejects_system_tools() {
        // 纯函数：文件名（去扩展名、小写）命中黑名单（含 V6.3 补全的 LOLBins）
        for name in [
            "cmd.exe",
            "powershell.exe",
            "PWSh.EXE",
            "regedit.exe",
            "taskkill.exe",
            "diskpart.exe",
            "format.exe",
            "mshta.exe",
            "rundll32.exe",
            // V6.3 安全加固新增：脚本宿主 / 下载执行 / 改配置 / 服务计划任务
            "wscript.exe",
            "cscript.exe",
            "regsvr32.exe",
            "certutil.exe",
            "bitsadmin.exe",
            "schtasks.exe",
            "forfiles.exe",
            "wmic.exe",
            "sc.exe",
            "net.exe",
            "dism.exe",
            "sfc.exe",
            "vssadmin.exe",
            "wbadmin.exe",
            "gpedit.exe",
            "cacls.exe",
            "mklink.exe",
            "reg.exe",
            "psexec.exe",
        ] {
            assert!(is_blacklisted_exe(name), "{name} 应在黑名单");
        }
        // 安全工具不受影响
        for name in [
            "ffmpeg.exe",
            "node.exe",
            "git.exe",
            "Trae.exe",
            "code.exe",
            "python.exe",
        ] {
            assert!(!is_blacklisted_exe(name), "{name} 不应在黑名单");
        }
        // 入口统一拦截：exe_to_plugin_in 对黑名单 exe 直接拒绝（第一道保险）
        let base = tmp_dir("blacklist");
        let cmd = base.join("cmd.exe");
        std::fs::write(&cmd, b"MZ fake").unwrap();
        let err = exe_to_plugin_in(
            &base,
            cmd.to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("黑名单 exe 应被 exe_to_plugin_in 拒绝");
        assert_eq!(err.code, "EXE_TOOL_BLACKLIST");
        // confirm_auto_install_in 复验黑名单（第二道保险：即使绕过搜索直接确认也被拒）
        let err2 = confirm_auto_install_in(&base, cmd.to_str().unwrap())
            .expect_err("confirm_auto_install 应复验黑名单");
        assert_eq!(err2.code, "EXE_TOOL_BLACKLIST");
        // 非黑名单正常 exe 可被 confirm 封装（路径存在性校验后续由 exe_to_plugin_in 承担）
        let ok = base.join("ffmpeg.exe");
        std::fs::write(&ok, b"MZ fake").unwrap();
        let info =
            confirm_auto_install_in(&base, ok.to_str().unwrap()).expect("非黑名单 exe 应封装成功");
        assert!(info.id.starts_with("local-tool-"));
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- Agent Reach（V8.0）：API 插件生成 + DPAPI 密钥保险箱 ----

    /// REST API → 插件：plugin.json 含 type=api/apiKind/endpoint/credentialRef，
    /// 且**绝不明文**出现 Key；index.mjs 用 fetch + 读 WTE_PLUGIN_SECRET；密文落盘到 secrets/。
    #[test]
    fn api_to_plugin_rest_clean_manifest_and_secret() {
        let base = tmp_dir("api-rest");
        const KEY: &str = "sk-secret-123456";
        let info = api_to_plugin_in(
            &base,
            "https://api.xxx.com/v1",
            "rest",
            Some("天气服务".into()),
            Some("测试 REST API".into()),
            Some(KEY.into()),
        )
        .expect("rest API 应封装成功");

        assert_eq!(info.plugin_type, "api", "插件类型应为 api");
        assert_eq!(info.signature_status, "local", "宿主本地生成应写入 local 回执");
        assert!(
            info.id.starts_with("local-api-"),
            "id 应为 local-api-*：{}",
            info.id
        );

        // plugin.json：结构 + 无明文 Key
        let manifest_raw =
            std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap();
        assert!(
            !manifest_raw.contains(KEY),
            "plugin.json 绝不允许出现明文 API Key"
        );
        let m: serde_json::Value = serde_json::from_str(&manifest_raw).unwrap();
        assert_eq!(m["type"], "api");
        assert_eq!(m["apiKind"], "rest");
        assert_eq!(m["endpoint"], "https://api.xxx.com/v1");
        assert_eq!(m["credentialKind"], "dpapi");
        assert!(
            m["credentialRef"].as_str().unwrap().contains("secrets/"),
            "credentialRef 应指向 secrets/：{}",
            m["credentialRef"]
        );
        assert_eq!(m["runtime"], "node", "适配器跑 Node");
        assert_eq!(m["entry"], "index.mjs");

        // index.mjs：fetch 形态 + 安全注释
        let adapter = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(adapter.contains("callApi"), "适配器应实现 callApi");
        assert!(adapter.contains("fetch("), "REST 形态应使用全局 fetch");
        assert!(
            adapter.contains("WTE_PLUGIN_SECRET"),
            "适配器应引用 WTE_PLUGIN_SECRET"
        );
        assert!(adapter.contains("Authorization"), "应注入 Bearer 头");
        assert!(!adapter.contains(KEY), "适配器源码绝不允许内嵌明文 Key");

        // 密钥密文落盘：存在、非空、不含明文（DPAPI 密文是二进制）
        let secret_path = secret_dir().join(format!("{}.bin", info.id));
        assert!(secret_path.exists(), "secrets/<id>.bin 应已落盘");
        let cipher = std::fs::read(&secret_path).unwrap();
        assert!(!cipher.is_empty(), "密文不能为空");
        assert!(
            !cipher.windows(KEY.len()).any(|w| w == KEY.as_bytes()),
            "密文文件绝不允许含明文 Key 子串"
        );

        // 清理：临时插件目录 + 真实 secrets 文件
        std::fs::remove_dir_all(&base).ok();
        secret_clear(&info.id);
    }

    /// MCP 启动命令 → 插件：index.mjs 必须是真 JSON-RPC stdio 客户端（initialize/tools/list/tools/call）。
    #[test]
    fn api_to_plugin_mcp_generates_spawn_adapter() {
        let base = tmp_dir("api-mcp");
        let info = api_to_plugin_in(
            &base,
            "npx -y @modelcontextprotocol/server-filesystem ./data",
            "mcp",
            None,
            None,
            None,
        )
        .expect("mcp 应封装成功");
        assert_eq!(info.plugin_type, "api");
        let m: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(m["apiKind"], "mcp");
        assert_eq!(m["runtime"], "node");

        let adapter = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(
            adapter.contains("child_process"),
            "MCP 形态应 import child_process"
        );
        assert!(adapter.contains("spawn("), "MCP 形态应使用 spawn");
        assert!(adapter.contains("DANGEROUS"), "应带危险命令黑名单");
        assert!(adapter.contains("blocked: dangerous"), "应拦截危险命令");
        assert!(adapter.contains("initialize"), "必须做 MCP initialize 握手");
        assert!(adapter.contains("tools/list"), "必须支持 tools/list");
        assert!(adapter.contains("tools/call"), "必须支持 tools/call");
        assert!(adapter.contains("jsonrpc"), "必须是 JSON-RPC 2.0 帧");
        assert!(
            !adapter.contains("timeout 5000ms"),
            "旧实现「等 5 秒抓 stdout」必须移除"
        );
        assert!(
            adapter.contains("get_system_prompt"),
            "应实现 get_system_prompt"
        );

        std::fs::remove_dir_all(&base).ok();
    }

    /// DPAPI 加解密往返：加密后能还原原文（Windows 专属；非 Windows 不编这个测试）。
    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_preserves_secret() {
        let plain = "sk-roundtrip-测试密钥-xyz";
        let cipher = dpapi_encrypt(plain.as_bytes()).expect("加密不应失败");
        assert!(!cipher.is_empty());
        let dec = dpapi_decrypt(&cipher).expect("解密不应失败");
        assert_eq!(String::from_utf8(dec).unwrap(), plain, "往返应还原原文");
        assert!(
            !cipher.windows(plain.len()).any(|w| w == plain.as_bytes()),
            "密文不应含明文子串"
        );
    }

    /// 生成的 index.mjs 必须通过 `node --check`（真实语法可解析），REST + MCP 双形态都验。
    /// node 缺失时跳过（不因测试机无 node 而失败）。
    #[test]
    fn api_adapter_passes_node_syntax_check() {
        // node 可用性探测
        let has_node = std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !has_node {
            eprintln!("node 不在 PATH，跳过 index.mjs 语法检查");
            return;
        }

        for (kind, ep) in [
            ("rest", "https://api.xxx.com/v1"),
            (
                "mcp",
                "npx -y @modelcontextprotocol/server-filesystem ./data",
            ),
        ] {
            let _node_guard = node_guard();
            let base = tmp_dir(&format!("api-syntax-{kind}"));
            let info = api_to_plugin_in(&base, ep, kind, None, None, None).expect("应生成插件");
            let mjs = base.join(&info.id).join("index.mjs");
            let out = std::process::Command::new("node")
                .arg("--check")
                .arg(&mjs)
                .output()
                .expect("node --check 应可执行");
            assert!(
                out.status.success(),
                "{kind} 适配器 node --check 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
            std::fs::remove_dir_all(&base).ok();
        }
    }

    // ---- Self-Improving 级别二 · 组合技能自组装 ----
    #[test]
    fn combo_assemble_creates_skill_plugin() {
        let base = tmp_dir("combo-assemble");
        let steps = vec![
            ComboStep {
                name: "apply_patch".into(),
                args: serde_json::json!({"path": "src/main.cpp", "patch": "SEARCH\nREPLACE"}),
            },
            ComboStep {
                name: "write_file".into(),
                args: serde_json::json!({"code": "int main(){}"}),
            },
            ComboStep {
                name: "compile".into(),
                args: serde_json::json!({}),
            },
        ];
        let info = assemble_combo_skill_in(
            &base,
            "Qt 编译报错修复 SOP",
            "复现 Qt 修复路径",
            "做一个 Qt 程序",
            &steps,
        )
        .expect("组装应成功");
        assert_eq!(info.plugin_type, "skill");
        assert_eq!(info.signature_status, "local", "宿主本地组装应写入 local 回执");
        assert!(info.id.starts_with("combo-"), "id 应为 combo- 前缀");

        let manifest: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["type"], "skill");
        assert_eq!(manifest["combo"], true, "应打 combo 标记");
        assert_eq!(manifest["comboStepCount"], 3);
        assert_eq!(manifest["methods"][0], "get_system_prompt");
        assert_eq!(manifest["methods"][1], "runSteps");

        let mjs = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(
            mjs.contains("get_system_prompt"),
            "应实现 get_system_prompt"
        );
        assert!(mjs.contains("runSteps"), "应实现 runSteps");
        assert!(mjs.contains("apply_patch"), "应内嵌步骤名");
        assert!(mjs.contains("STEPS"), "应内嵌 STEPS 数组");
        assert!(mjs.contains("组合技能"), "应内嵌组合技能提示");

        assert!(
            base.join(&info.id).join(".contract.json").is_file(),
            "应有安装回执"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn combo_assemble_rejects_empty_steps() {
        let base = tmp_dir("combo-empty");
        let err = assemble_combo_skill_in(&base, "空技能", "", "", &[]).unwrap_err();
        assert_eq!(
            err.code, "COMBO_EMPTY_STEPS",
            "空步骤应报 COMBO_EMPTY_STEPS"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实端到端（REST）：生成插件 → 真实 spawn node 适配器（注入 WTE_PLUGIN_SECRET）→
    /// 真实 JSON-RPC 调 callApi → 命中本地 HTTP 端点，服务器端确认收到 Bearer 密钥注入。
    #[test]
    fn api_end_to_end_rest_callapi_hits_local_server_with_bearer() {
        use std::io::Read;
        use std::net::TcpListener;

        // node 不可用则跳过（不因测试机无 node 失败）。拿 node 锁避开 abort 用例的 node.exe 强杀。
        let _node_guard = node_guard();
        if !std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            eprintln!("node 不在 PATH，跳过 REST 端到端");
            return;
        }

        // 1) 本地 HTTP 端点：读满请求头，记录 Authorization，回 JSON
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地端口");
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("接受连接");
            let mut req = Vec::new();
            let mut buf = [0u8; 2048];
            // 读到请求头结束（\r\n\r\n），GET 无 body
            loop {
                let n = sock.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if req.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let req = String::from_utf8_lossy(&req).to_string();
            let auth = req
                .lines()
                .find(|l| l.to_lowercase().starts_with("authorization:"))
                .map(|l| l.trim().to_string())
                .unwrap_or_default();
            let body = r#"{"pong":true,"echo":"e2e"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes());
            (auth, req)
        });

        const KEY: &str = "sk-e2e-secret-xyz";
        let base = tmp_dir("e2e-rest");
        let info = api_to_plugin_in(
            &base,
            &format!("http://{addr}/v1"),
            "rest",
            Some("端到端".into()),
            None,
            Some(KEY.into()),
        )
        .expect("应生成插件");

        // 2) 真实 spawn node 适配器（镜像 plugin_runtime：cwd=插件目录 + WTE_PLUGIN_SECRET）
        let entry = base.join(&info.id).join("index.mjs");
        let mut child = std::process::Command::new("node")
            .arg(&entry)
            .current_dir(base.join(&info.id))
            .env("WTE_PLUGIN_SECRET", KEY)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn node 适配器");

        // 3) 发 JSON-RPC：callApi GET /ping
        {
            use std::io::Write;
            let mut stdin = child.stdin.take().unwrap();
            writeln!(
                stdin,
                r#"{{"id":1,"method":"callApi","params":{{"method":"GET","path":"/ping"}}}}"#
            )
            .unwrap();
        }

        // 4) 读响应
        let stdout = child.stdout.take().unwrap();
        let mut line = String::new();
        {
            use std::io::{BufRead, BufReader};
            BufReader::new(stdout)
                .read_line(&mut line)
                .expect("读响应行");
        }
        let resp: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["ok"], true, "callApi 应成功：{line}");
        assert_eq!(resp["result"]["status"], 200);
        assert_eq!(
            resp["result"]["json"]["pong"], true,
            "应拿到服务器回显：{line}"
        );

        // 5) 服务器端确认 Bearer 注入生效
        let (auth, req) = server.join().expect("服务器线程");
        assert!(
            auth.contains(&format!("Bearer {KEY}")),
            "适配器应注入 Bearer 密钥，实际：{auth}"
        );
        assert!(
            req.to_lowercase().contains("get /v1/ping"),
            "应请求 /v1/ping：{req}"
        );

        // 6) 清理
        let _ = child.kill();
        let _ = child.wait();
        std::fs::remove_dir_all(&base).ok();
        secret_clear(&info.id);
    }

    /// 真实端到端（MCP）：生成 mcp 插件 → spawn 适配器 → callApi 捕获子进程 stdout。
    #[test]
    fn api_end_to_end_mcp_real_jsonrpc() {
        let _node_guard = node_guard();
        if !std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            eprintln!("node 不在 PATH，跳过 MCP 端到端");
            return;
        }
        let base = tmp_dir("e2e-mcp");
        // 最小可用的 MCP 服务（stdio + NDJSON JSON-RPC）：初始化 / tools/list / tools/call。
        let server = base.join("fake-mcp.mjs");
        std::fs::write(
            &server,
            r#"import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") {
    reply({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-mcp", version: "1" } });
  } else if (m.method === "tools/list") {
    reply({ tools: [{ name: "echo", description: "echo back", inputSchema: { type: "object" } }] });
  } else if (m.method === "tools/call") {
    reply({ content: [{ type: "text", text: "42:" + m.params.name }] });
  }
});
"#,
        )
        .unwrap();
        let endpoint = format!("node {}", server.display());
        let info =
            api_to_plugin_in(&base, &endpoint, "mcp", None, None, None).expect("生成 mcp 插件");
        let entry = base.join(&info.id).join("index.mjs");
        let mut child = std::process::Command::new("node")
            .arg(&entry)
            .current_dir(base.join(&info.id))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn 适配器");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut reader = {
            use std::io::BufReader;
            BufReader::new(stdout)
        };
        let mut call = |id: u32, params: &str| -> serde_json::Value {
            use std::io::{BufRead, Write};
            writeln!(
                stdin,
                r#"{{"id":{id},"method":"callApi","params":{params}}}"#
            )
            .unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).expect("读响应行");
            serde_json::from_str(line.trim())
                .unwrap_or_else(|e| panic!("响应不是 JSON：{line}（{e}）"))
        };

        let list = call(1, r#"{"method":"tools/list"}"#);
        assert_eq!(list["result"]["ok"], true, "tools/list 应成功：{list}");
        assert!(
            list["result"]["json"]["tools"][0]["name"].as_str() == Some("echo"),
            "应拿到 tools/list 结果：{list}"
        );

        let invoked = call(2, r#"{"tool":"echo","arguments":{}}"#);
        assert_eq!(
            invoked["result"]["ok"], true,
            "tools/call 应成功：{invoked}"
        );
        assert!(
            invoked["result"]["json"]["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .contains("42:echo"),
            "应拿到 tools/call 结果：{invoked}"
        );
        let _ = child.kill();
        let _ = child.wait();
        std::fs::remove_dir_all(&base).ok();
    }
}
