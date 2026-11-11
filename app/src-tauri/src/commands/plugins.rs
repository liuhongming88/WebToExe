//! 插件管理系统：扫描 / 安装 / 启停 `%APPDATA%/WebToExe/plugins/` 下的插件。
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
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::AppHandle;

/// 插件根目录：`%APPDATA%/WebToExe/plugins`。
pub fn plugins_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("plugins")
}

// ---------------------------------------------------------------------------
// 内置插件：provider-web-rpa（网页 RPA 白嫖通道）
// ---------------------------------------------------------------------------
//
// runtime="builtin"：真正执行由宿主 RPA 分支驱动（嵌入式网页 AI 抓取回复），
// 插件中心可见、可启停；node 子进程不负责执行，仅作契约合法入口。
// 首次启动（ensure_builtin_plugins）把清单与入口种子到插件目录。

/// 内置插件清单（编译期打包，随应用分发）。
const BUILTIN_PLUGIN_ID: &str = "provider-web-rpa";
const BUILTIN_PLUGIN_MANIFEST: &str = include_str!("../../plugins/provider-web-rpa/plugin.json");
const BUILTIN_PLUGIN_ENTRY: &str = include_str!("../../plugins/provider-web-rpa/index.mjs");

/// 首次启动把内置插件种子到插件目录（已存在则跳过，保留用户启停状态）。
/// 失败不阻断启动：插件中心少一个内置项而已。
pub fn ensure_builtin_plugins() {
    seed_builtin_to(&plugins_dir());
}

/// 把内置插件种子到指定根目录（测试可注入临时目录；生产传 plugins_dir）。
fn seed_builtin_to(base: &Path) {
    if find_plugin_dir(base, BUILTIN_PLUGIN_ID).is_some() {
        return;
    }
    let dir = base.join(BUILTIN_PLUGIN_ID);
    if let Some(parent) = dir.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let _ = std::fs::write(dir.join("plugin.json"), BUILTIN_PLUGIN_MANIFEST);
    let _ = std::fs::write(dir.join("index.mjs"), BUILTIN_PLUGIN_ENTRY);
    // 安装回执（契约 §1.4）：审计与幂等识别
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let contract = serde_json::json!({
        "contractVersion": "0.1.0",
        "installedAt": now,
        "builtin": true,
    });
    let _ = std::fs::write(
        dir.join(".contract.json"),
        serde_json::to_string(&contract).unwrap_or_else(|_| "{}".into()),
    );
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
    /// 运行状态：installed / running / ready / idle / busy / load_failed / crashed / disabled（契约 §3.2）
    #[serde(default = "default_status")]
    pub status: String,
    /// 安装时间（毫秒，来自 .contract.json，回退 plugin.json mtime）
    #[serde(default)]
    pub installed_at: u64,
    /// 插件作者（manifest.author）
    #[serde(default)]
    pub author: String,
}

fn default_status() -> String {
    "installed".to_string()
}

/// 安装时用于读取 id 的严格清单（只需 id 字段，其余从 zip 内 plugin.json 全量保留）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginManifest {
    id: String,
    #[serde(default)]
    name: String,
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
fn parse_plugin_info(dir: &Path) -> Option<PluginInfo> {
    let raw = std::fs::read_to_string(dir.join("plugin.json")).ok()?;
    let mut info: PluginInfo = serde_json::from_str(&raw).ok()?;
    info.dir = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string());
    // 运行状态：未运行的插件由 enabled 推导（契约 §4.7：installed / disabled）。
    if info.enabled {
        info.status = "installed".to_string();
    } else {
        info.status = "disabled".to_string();
    }
    // 安装时间：优先 .contract.json 的 installedAt，否则回退 plugin.json mtime。
    info.installed_at = read_installed_at(dir);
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

// ---------------------------------------------------------------------------
// get_plugins
// ---------------------------------------------------------------------------

/// 扫描 `base` 下所有子目录，解析各 plugin.json 返回已启用/禁用的插件列表。
/// 跳过隐藏目录（`.staging-*` 等）、无 plugin.json 或解析失败的目录。
fn scan_plugins(base: &Path) -> Vec<PluginInfo> {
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
fn find_plugin_dir(base: &Path, id: &str) -> Option<PathBuf> {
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
    fn walk(dir: &Path, file_name: &str, depth: usize, max_depth: usize, base: &Path, out: &mut Option<PathBuf>) {
        if out.is_some() || depth > max_depth {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return };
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
fn extract_zip_safe(archive: &mut zip::ZipArchive<std::fs::File>, staging: &Path) -> Result<(), AppError> {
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

/// 安装 zip 插件到 `base`：解压到 staging → 校验 plugin.json → 移入 `base/<id>/`。
/// 任一环节失败都会清理已解压文件并报错（绝不留下半成品 / 越界文件）。
fn install_zip_to(base: &Path, zip_path: &Path) -> Result<PluginInfo, AppError> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("无法打开插件包：{e}")))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("PLUGIN_INVALID", format!("不是有效的 zip 文件：{e}")))?;

    std::fs::create_dir_all(base).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let staging = base.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging).map_err(|e| AppError::internal().with_detail(e.to_string()))?;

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
            return Err(AppError::new("PLUGIN_IO", format!("读取 plugin.json 失败：{e}")));
        }
    };
    let manifest: PluginManifest = match serde_json::from_str(&raw) {
        Ok(m) => m,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(AppError::new("PLUGIN_JSON", format!("plugin.json 解析失败：{e}")));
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
        return Err(AppError::new("PLUGIN_INVALID", "plugin.json 缺少 name 字段"));
    }
    let id = manifest.id.clone();

    // 3) 移入 base/<id>/（同名覆盖 = 升级）
    let target = base.join(&id);
    if target.exists() {
        std::fs::remove_dir_all(&target)
            .map_err(|e| AppError::internal().with_detail(format!("清理旧插件失败：{e}")))?;
    }
    // content_root = plugin.json 所在目录（staging 根或单层包裹目录）
    let content_root = manifest_rel.parent().map(|p| p.to_path_buf()).unwrap_or_default();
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

    // 5) 返回解析后的 PluginInfo
    parse_plugin_info(&target).ok_or_else(|| {
        let _ = std::fs::remove_dir_all(&target);
        AppError::new("PLUGIN_JSON", "plugin.json 解析失败，已清理")
    })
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
    install_zip_to(&plugins_dir(), Path::new(&archive_path))
}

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
#[tauri::command]
pub fn uninstall_plugin(plugin_id: String, purge_data: bool) -> Result<(), AppError> {
    let dir = find_plugin_dir(&plugins_dir(), &plugin_id).ok_or_else(|| {
        AppError::new(
            "PLUGIN_NOT_FOUND",
            format!("未找到插件：{plugin_id}"),
        )
    })?;
    if purge_data {
        std::fs::remove_dir_all(&dir).map_err(|e| {
            AppError::internal().with_detail(format!("删除插件目录失败：{e}"))
        })?;
        return Ok(());
    }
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
    Ok(())
}

/// get_plugin_detail(pluginId) -> PluginInfo（契约 §3.1 配套）
#[tauri::command]
pub fn get_plugin_detail(plugin_id: String) -> Result<PluginInfo, AppError> {
    let dir = find_plugin_dir(&plugins_dir(), &plugin_id).ok_or_else(|| {
        AppError::new(
            "PLUGIN_NOT_FOUND",
            format!("未找到插件：{plugin_id}"),
        )
    })?;
    parse_plugin_info(&dir).ok_or_else(|| {
        AppError::new("PLUGIN_JSON", format!("解析插件 {plugin_id} 失败"))
    })
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "webtoexe-plugin-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 写一个假 plugin.json 到 dir。
    fn write_plugin_json(dir: &Path, id: &str, name: &str, version: &str, ptype: &str, enabled: bool) {
        std::fs::create_dir_all(dir).unwrap();
        let json = serde_json::json!({
            "id": id,
            "name": name,
            "version": version,
            "type": ptype,
            "enabled": enabled,
        });
        std::fs::write(dir.join("plugin.json"), serde_json::to_string_pretty(&json).unwrap()).unwrap();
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

    // ---- 1. get_plugins：正确解析假 plugin.json ----
    #[test]
    fn get_plugins_parses_plugin_json() {
        let base = tmp_dir("scan");
        write_plugin_json(&base.join("demo"), "demo", "演示插件", "1.2.3", "rpa", true);
        write_plugin_json(&base.join("net"), "net-plugin", "网络助手", "0.9.0", "web", false);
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
        let net = list.iter().find(|p| p.id == "net-plugin").expect("应有 net-plugin");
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
        make_zip(&zip, &[
            ("hello/plugin.json", serde_json::to_string_pretty(&manifest).unwrap().as_bytes()),
            ("hello/main.js", b"console.log('hi');"),
        ]);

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
        make_zip(&zip, &[
            ("plugin.json", br#"{"id":"evil","name":"evil"}"#),
            ("../evil.txt", b"pwned"),
        ]);

        let err = install_zip_to(&base, &zip).expect_err("必须拒绝 ../ 路径穿越");
        assert_eq!(err.code, "PLUGIN_UNSAFE", "应报 PLUGIN_UNSAFE：{}", err.message);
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
}
