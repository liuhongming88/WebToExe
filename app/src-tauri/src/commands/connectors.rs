//! 内置连接器（V9.1）：GitHub 代码托管 + S3 兼容对象存储。
//!
//! 设计口径：连接器**不是**平行子系统，而是「插件通道 + DPAPI 密钥保险箱」的一种内置预设：
//! - 保存凭据 → 生成/更新固定 id 的平台原生 api 插件（`apiKind=connector`）；
//! - 主脑照旧经 `invoke_plugin(pluginId, method="callApi")` 调用，适配器内实现具体动作；
//! - 凭据是多字段 JSON（GitHub 的 token / S3 的 endpoint+bucket+AK+SK 等），
//!   DPAPI 加密落盘 `secrets/<pluginId>.bin`，只在插件进程 spawn 时注入
//!   `WTE_PLUGIN_SECRET`（进程内存态），绝不出现在 plugin.json、日志或返回值里。
//!
//! 安全红线：
//! - 固定插件 id（connector-github / connector-s3），重复保存只更新不重复安装；
//! - 必填字段缺失时拒绝保存，且报错只说是哪个字段，不回显任何已存值；
//! - 适配器执行 git 一律 spawn 参数数组（不经 shell），Token 走 `http.extraheader`，
//!   不写进 remote URL，输出统一做密钥脱敏。

use crate::error::AppError;
use serde::Serialize;
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::OnceLock;

/// 连接器表单字段（前端据此渲染，secret=true 用密码框且不回显）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorField {
    pub key: &'static str,
    pub label: &'static str,
    pub placeholder: &'static str,
    pub secret: bool,
    pub required: bool,
}

/// 内置连接器预设（编译期常量，离线可用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPreset {
    pub id: &'static str,
    pub name: &'static str,
    pub icon: &'static str,
    pub summary: &'static str,
    /// 保存凭据后生成的插件 id（稳定不变，主脑按它调用）
    pub plugin_id: &'static str,
    pub fields: &'static [ConnectorField],
    pub actions: &'static [&'static str],
    pub homepage: &'static str,
}

/// 连接器状态（前端展示「是否已接入 / 凭据是否已保存」）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    pub id: String,
    pub name: String,
    pub plugin_id: String,
    pub installed: bool,
    pub enabled: bool,
    pub has_credential: bool,
    pub version: String,
}

pub static CONNECTORS: [ConnectorPreset; 2] = [
    ConnectorPreset {
        id: "github",
        name: "GitHub 代码托管",
        icon: "🐙",
        summary: "用 Personal Access Token 完成仓库初始化、提交、推送，以及创建 Release 并上传构建产物。Token 只进 DPAPI 保险箱。",
        plugin_id: "connector-github",
        fields: &[
            ConnectorField {
                key: "token",
                label: "Personal Access Token",
                placeholder: "ghp_… / github_pat_…（需 repo 写权限）",
                secret: true,
                required: true,
            },
            ConnectorField {
                key: "repo",
                label: "默认仓库（可选）",
                placeholder: "owner/repo，例如 your-name/your-project",
                secret: false,
                required: false,
            },
            ConnectorField {
                key: "branch",
                label: "默认分支（可选）",
                placeholder: "main",
                secret: false,
                required: false,
            },
        ],
        actions: &["test", "status", "init", "commit", "push", "release"],
        homepage: "https://github.com/settings/tokens",
    },
    ConnectorPreset {
        id: "s3",
        name: "对象存储（S3 兼容）",
        icon: "🪣",
        summary: "对接 AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS（S3 兼容）等：列对象、上传文件或目录、生成公开链接与预签名 URL。",
        plugin_id: "connector-s3",
        fields: &[
            ConnectorField {
                key: "endpoint",
                label: "Endpoint",
                placeholder: "https://s3.us-east-1.amazonaws.com 或 http://127.0.0.1:9000",
                secret: false,
                required: true,
            },
            ConnectorField {
                key: "bucket",
                label: "Bucket",
                placeholder: "my-bucket",
                secret: false,
                required: true,
            },
            ConnectorField {
                key: "region",
                label: "Region",
                placeholder: "us-east-1",
                secret: false,
                required: true,
            },
            ConnectorField {
                key: "accessKeyId",
                label: "Access Key ID",
                placeholder: "AKIA…",
                secret: false,
                required: true,
            },
            ConnectorField {
                key: "secretAccessKey",
                label: "Secret Access Key",
                placeholder: "••••••••",
                secret: true,
                required: true,
            },
            ConnectorField {
                key: "publicBaseUrl",
                label: "公开访问基础 URL（可选）",
                placeholder: "https://cdn.example.com（用于生成公开链接）",
                secret: false,
                required: false,
            },
        ],
        actions: &["test", "list", "upload", "presign", "url"],
        homepage: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/sig-v4-authenticating-requests.html",
    },
];

fn preset_of(preset_id: &str) -> Result<&'static ConnectorPreset, AppError> {
    let id = preset_id.trim().to_lowercase();
    CONNECTORS
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::new("CONNECTOR_UNKNOWN", format!("未知的连接器：{preset_id}")))
}

/// 列内置连接器（扩展中心【连接器】页签渲染用）。
#[tauri::command]
pub fn connector_presets() -> Vec<ConnectorPreset> {
    CONNECTORS
        .iter()
        .map(|p| ConnectorPreset {
            id: p.id,
            name: p.name,
            icon: p.icon,
            summary: p.summary,
            plugin_id: p.plugin_id,
            fields: p.fields,
            actions: p.actions,
            homepage: p.homepage,
        })
        .collect()
}

/// 连接器安装/凭据状态。
#[tauri::command]
pub fn connector_status() -> Vec<ConnectorStatus> {
    let base = crate::commands::plugins::plugins_dir();
    let plugins = crate::commands::plugins::scan_plugins(&base);
    CONNECTORS
        .iter()
        .map(|p| {
            let hit = plugins.iter().find(|x| x.id == p.plugin_id);
            ConnectorStatus {
                id: p.id.to_string(),
                name: p.name.to_string(),
                plugin_id: p.plugin_id.to_string(),
                installed: hit.is_some(),
                enabled: hit.map(|x| x.enabled).unwrap_or(false),
                has_credential: crate::commands::plugins::secret_exists(p.plugin_id),
                version: hit.map(|x| x.version.clone()).unwrap_or_default(),
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 配置校验
// ---------------------------------------------------------------------------

fn invalid(msg: impl Into<String>) -> AppError {
    AppError::new("CONNECTOR_CONFIG", msg.into())
}

/// 解析并校验 HTTP(S) URL：仅用于 endpoint / publicBaseUrl。
fn validate_http_url(raw: &str, field: &str) -> Result<(), AppError> {
    let url =
        reqwest::Url::parse(raw).map_err(|_| invalid(format!("「{field}」不是合法 URL：{raw}")))?;
    let scheme = url.scheme().to_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(invalid(format!(
            "「{field}」必须以 http:// 或 https:// 开头"
        )));
    }
    if url.host_str().unwrap_or("").is_empty() {
        return Err(invalid(format!("「{field}」缺少主机名")));
    }
    Ok(())
}

/// 校验 `owner/repo`（GitHub 用户名/组织名与仓库名允许字母数字 . _ -）。
fn validate_repo(repo: &str) -> Result<(), AppError> {
    let mut parts = repo.split('/');
    let owner = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    if parts.next().is_some() || owner.is_empty() || name.is_empty() {
        return Err(invalid(
            "仓库格式无效：应为 owner/repo，例如 your-name/your-project",
        ));
    }
    let ok = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    if !ok(owner) || !ok(name) {
        return Err(invalid("仓库名只能包含字母、数字、. _ -（owner/repo）"));
    }
    Ok(())
}

/// 分支名校验：不允许空格、前导 `-`、`..`，避免被当成 git 参数。
fn validate_ref(name: &str, field: &str) -> Result<(), AppError> {
    let bad = name.starts_with('-')
        || name.contains("..")
        || name
            .chars()
            .any(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/')));
    if bad {
        return Err(invalid(format!("「{field}」名称无效：{name}")));
    }
    Ok(())
}

fn validate_bucket(bucket: &str) -> Result<(), AppError> {
    let bad = bucket.is_empty()
        || bucket.len() > 255
        || bucket
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '/' | '\\' | '?' | '#'));
    if bad {
        return Err(invalid(
            "Bucket 名称无效（不能为空、不能含空格或 / \\ ? #）",
        ));
    }
    Ok(())
}

fn validate_region(region: &str) -> Result<(), AppError> {
    if region.is_empty()
        || !region
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(invalid("Region 名称无效（例如 us-east-1）"));
    }
    Ok(())
}

/// 把「本次提交的表单 + 保险箱里已存的旧值」合并成完整凭据。
///
/// 表单留空 = 沿用旧值（避免每次改一项都要重填 Token/密钥）；
/// 必填项合并后仍为空 → 拒绝保存。
fn merged_config(
    preset: &ConnectorPreset,
    incoming: &Map<String, Value>,
) -> Result<Map<String, Value>, AppError> {
    let old = crate::commands::plugins::secret_load(preset.plugin_id)
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut out = Map::new();
    for f in preset.fields {
        let raw = incoming
            .get(f.key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let value = if raw.is_empty() {
            old.get(f.key)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string()
        } else {
            raw
        };
        if f.required && value.is_empty() {
            return Err(invalid(format!("请填写「{}」", f.label)));
        }
        if !value.is_empty() {
            out.insert(f.key.to_string(), Value::String(value));
        }
    }
    Ok(out)
}

fn validate_config(preset: &ConnectorPreset, cfg: &Map<String, Value>) -> Result<(), AppError> {
    let text = |k: &str| {
        cfg.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    if preset.id == "github" {
        if let Some(repo) = cfg
            .get("repo")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            validate_repo(repo.trim())?;
        }
        if let Some(branch) = cfg
            .get("branch")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            validate_ref(branch.trim(), "默认分支")?;
        }
        return Ok(());
    }
    validate_http_url(&text("endpoint"), "Endpoint")?;
    validate_bucket(&text("bucket"))?;
    validate_region(&text("region"))?;
    if text("accessKeyId").is_empty() {
        return Err(invalid("请填写「Access Key ID」"));
    }
    if text("secretAccessKey").is_empty() {
        return Err(invalid("请填写「Secret Access Key」"));
    }
    let public_base = text("publicBaseUrl");
    if !public_base.is_empty() {
        validate_http_url(&public_base, "公开访问基础 URL")?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 插件生成（固定 id，幂等更新）
// ---------------------------------------------------------------------------

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_plugin(
    base: &Path,
    preset: &ConnectorPreset,
    enabled: bool,
) -> Result<crate::commands::plugins::PluginInfo, AppError> {
    let dir = base.join(preset.plugin_id);
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::internal().with_detail(format!("创建连接器插件目录失败：{e}")))?;
    let manifest = serde_json::json!({
        "id": preset.plugin_id,
        "name": preset.name,
        "version": "1.0.0",
        "type": "api",
        "author": "WebToExeLhm",
        "description": format!("{}｜{}", preset.summary, preset.homepage),
        "entry": "index.mjs",
        "runtime": "node",
        "enabled": enabled,
        "methods": ["get_system_prompt", "callApi"],
        "permissions": { "network": true, "spawn": true, "data": { "read": true } },
        "hostMinVersion": "8.0.0",
        "apiKind": "connector",
        "connectorKind": preset.id,
        "endpoint": preset.id,
        "credentialRef": format!("secrets/{}.bin", preset.plugin_id),
        "credentialKind": "dpapi",
    });
    std::fs::write(
        dir.join("plugin.json"),
        serde_json::to_string_pretty(&manifest)
            .map_err(|e| AppError::internal().with_detail(format!("序列化插件清单失败：{e}")))?,
    )
    .map_err(|e| AppError::internal().with_detail(format!("写 plugin.json 失败：{e}")))?;
    std::fs::write(
        dir.join("index.mjs"),
        connector_index_mjs(preset.id).as_bytes(),
    )
    .map_err(|e| AppError::internal().with_detail(format!("写连接器适配器失败：{e}")))?;
    // 安装回执只在首次生成：保留原始安装时间，避免每次保存凭据都刷新 installedAt。
    let contract = dir.join(".contract.json");
    if !contract.is_file() {
        let body = serde_json::json!({
            "contractVersion": "0.1.0",
            "installedAt": now_millis(),
            "source": "builtin-connector",
            "signatureStatus": "local"
        });
        let _ = std::fs::write(
            contract,
            serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string()),
        );
    }
    crate::commands::plugins::parse_plugin_info(&dir)
        .ok_or_else(|| AppError::new("CONNECTOR_MANIFEST", "写入后解析连接器插件清单失败"))
}

/// 保存连接器凭据并生成/更新插件（纯逻辑，base=plugins 根目录，便于单测）。
pub fn save_connector_in(
    base: &Path,
    preset_id: &str,
    config: &Map<String, Value>,
) -> Result<crate::commands::plugins::PluginInfo, AppError> {
    let preset = preset_of(preset_id)?;
    let cfg = merged_config(preset, config)?;
    validate_config(preset, &cfg)?;

    // 旧清单的启停状态要保留（用户可能手动停用过连接器）。
    let enabled = std::fs::read_to_string(base.join(preset.plugin_id).join("plugin.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("enabled").and_then(|b| b.as_bool()))
        .unwrap_or(true);

    let secret = serde_json::to_string(&cfg)
        .map_err(|e| AppError::internal().with_detail(format!("序列化凭据失败：{e}")))?;
    crate::commands::plugins::secret_save(preset.plugin_id, &secret)?;
    write_plugin(base, preset, enabled)
}

/// 保存连接器凭据（IPC 入口）。
#[tauri::command]
pub fn connector_save(
    preset_id: String,
    config: Value,
) -> Result<crate::commands::plugins::PluginInfo, AppError> {
    let map = config
        .as_object()
        .cloned()
        .ok_or_else(|| invalid("连接器配置必须是 JSON 对象"))?;
    save_connector_in(&crate::commands::plugins::plugins_dir(), &preset_id, &map)
}

// ---------------------------------------------------------------------------
// git 运行时定位（供适配器 WTE_GIT 注入）
// ---------------------------------------------------------------------------

/// 解析宿主内置 git（`%APPDATA%/WebToExeLhm/runtimes/git-2.47.1/mingw64/bin/git.exe`），
/// 找不到再回退 PATH 上的 git；都没有返回 None（适配器会回退裸 `git` 并如实报错）。
pub fn git_exe() -> Option<std::path::PathBuf> {
    static CACHE: OnceLock<Option<std::path::PathBuf>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let root = crate::toolchain::manager::app_data_root();
            let runtime = root.join("runtimes").join("git-2.47.1");
            let cands = [
                runtime.join("mingw64").join("bin").join("git.exe"),
                runtime.join("cmd").join("git.exe"),
                runtime.join("bin").join("git.exe"),
            ];
            if let Some(p) = cands.iter().find(|p| p.is_file()) {
                return Some(p.clone());
            }
            let ok = std::process::Command::new("git")
                .arg("--version")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                Some(std::path::PathBuf::from("git"))
            } else {
                None
            }
        })
        .clone()
}

// ---------------------------------------------------------------------------
// 适配器模板
// ---------------------------------------------------------------------------

const GITHUB_BODY: &str = r###"
const ACTIONS = ["test", "status", "init", "commit", "push", "release"];
const CONF = (() => { try { return JSON.parse(SECRET_RAW || "{}") || {}; } catch (e) { return {}; } })();
const TOKEN = String(CONF.token || "").trim();
const TOKEN_BASIC = TOKEN ? Buffer.from("x-access-token:" + TOKEN).toString("base64") : "";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9._\/-]+$/;

function scrub(text) {
  let s = String(text == null ? "" : text);
  if (TOKEN) {
    s = s.split(TOKEN).join("***");
    if (TOKEN_BASIC) s = s.split(TOKEN_BASIC).join("***");
  }
  return s;
}
function fail(message) { throw new Error(message); }
function confText(key) { return String(CONF[key] || "").trim(); }
function pickRepo(value) {
  const repo = String(value || confText("repo")).trim();
  if (!repo) fail("请提供 repo（owner/repo，例如 your-name/your-repo）");
  if (!REPO_RE.test(repo)) fail("repo 格式无效：应为 owner/repo（仅字母数字 . _ -）");
  return repo;
}
function pickBranch(value) {
  const ref = String(value || confText("branch") || "main").trim();
  if (!REF_RE.test(ref) || ref.startsWith("-") || ref.includes("..")) fail("分支名无效：" + ref);
  return ref;
}
function pickTag(value) {
  const tag = String(value || "").trim();
  if (!tag) fail("请提供 tag（版本标签，例如 v1.0.0）");
  if (!REF_RE.test(tag) || tag.startsWith("-") || tag.includes("..")) fail("标签名无效：" + tag);
  return tag;
}
function needDir(value) {
  const raw = String(value || "").trim();
  if (!raw) fail("请提供 cwd（本地项目/仓库目录的绝对路径）");
  const dir = path.resolve(raw);
  let st = null;
  try { st = fs.statSync(dir); } catch (e) { fail("工作目录不存在：" + dir); }
  if (!st || !st.isDirectory()) fail("工作目录不是文件夹：" + dir);
  return dir;
}
function gitEnv() {
  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" });
  const exe = process.env.WTE_GIT || "git";
  if (exe !== "git") {
    const dir = path.dirname(exe);
    if (path.isAbsolute(dir)) env.PATH = dir + path.delimiter + (env.PATH || "");
  }
  return env;
}
function git(args, cwd) {
  const exe = process.env.WTE_GIT || "git";
  const r = spawnSync(exe, args, { cwd: cwd, env: gitEnv(), encoding: "utf8", windowsHide: true, timeout: 180000 });
  if (r.error) fail("启动 git 失败：" + r.error.message);
  const text = scrub(((r.stdout || "") + (r.stderr || ""))).trim();
  return { ok: r.status === 0, code: r.status, text: text };
}
function authArgs() { return ["-c", "http.extraheader=Authorization: Basic " + TOKEN_BASIC]; }
async function gh(pathname, options) {
  const opts = options || {};
  const res = await fetch("https://api.github.com" + pathname, {
    method: opts.method || "GET",
    headers: Object.assign({
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + TOKEN,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "WebToExeLhm-Connector",
      "Content-Type": "application/json"
    }, opts.headers || {}),
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { ok: res.ok, status: res.status, json: json, text: scrub(text).slice(0, 4000) };
}
function ghMessage(r) {
  const m = r.json && r.json.message ? String(r.json.message) : "";
  return m || (r.text || "").slice(0, 200);
}
async function callApi(params) {
  const p = params || {};
  const action = String(p.action || "").trim();
  if (!action) return { ok: false, error: "请传 action（" + ACTIONS.join(" / ") + "）" };
  if (!TOKEN) return { ok: false, error: "未配置凭据：请在「扩展中心 → 连接器」保存 GitHub Token（仅存 DPAPI 保险箱，不会回显）" };
  if (ACTIONS.indexOf(action) < 0) return { ok: false, error: "未知 action：" + action };
  try {
    if (action === "test") {
      const r = await gh("/user");
      if (!r.ok) return { ok: false, status: r.status, error: "GitHub 鉴权失败（HTTP " + r.status + "）：" + ghMessage(r) };
      return { ok: true, login: r.json && r.json.login, name: r.json && r.json.name };
    }
    if (action === "status") {
      const cwd = needDir(p.cwd);
      const inside = git(["rev-parse", "--is-inside-work-tree"], cwd);
      if (!inside.ok) return { ok: true, cwd: cwd, isRepo: false, hint: "该目录还不是 git 仓库，可先 action=init" };
      const st = git(["status", "--porcelain"], cwd);
      const files = st.text ? st.text.split(/\r?\n/).filter(Boolean) : [];
      const br = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
      return { ok: st.ok, cwd: cwd, isRepo: true, branch: br.ok ? br.text.trim() : "", dirty: files.length, files: files.slice(0, 100) };
    }
    if (action === "init") {
      const cwd = needDir(p.cwd);
      if (git(["rev-parse", "--is-inside-work-tree"], cwd).ok) return { ok: true, cwd: cwd, created: false };
      let r = git(["init", "-b", "main"], cwd);
      if (!r.ok) r = git(["init"], cwd);
      return { ok: r.ok, cwd: cwd, created: r.ok, output: r.text };
    }
    if (action === "commit") {
      const cwd = needDir(p.cwd);
      const message = String(p.message || "").trim() || "chore: update from WebToExeLhm";
      if (!git(["rev-parse", "--is-inside-work-tree"], cwd).ok) fail("该目录还不是 git 仓库，请先 init");
      const st = git(["status", "--porcelain"], cwd);
      if (!st.ok) fail("git status 失败：" + st.text);
      if (!st.text) return { ok: true, cwd: cwd, committed: false, message: "工作区没有改动，无需提交" };
      const add = git(["add", "-A"], cwd);
      if (!add.ok) fail("git add 失败：" + add.text);
      const c = git(["commit", "-m", message], cwd);
      if (!c.ok) fail("git commit 失败：" + c.text);
      const head = git(["rev-parse", "--short", "HEAD"], cwd);
      return { ok: true, cwd: cwd, committed: true, commit: head.ok ? head.text.trim() : "", message: message };
    }
    if (action === "push") {
      const cwd = needDir(p.cwd);
      const repo = pickRepo(p.repo);
      const branch = pickBranch(p.branch);
      const url = "https://github.com/" + repo + ".git";
      const r = git(authArgs().concat(["push", url, "HEAD:" + branch]), cwd);
      if (!r.ok) fail("git push 失败（请确认 Token 有仓库写权限，且已 commit）：" + r.text);
      return { ok: true, cwd: cwd, repo: repo, branch: branch, output: r.text };
    }
    const repo = pickRepo(p.repo);
    const tag = pickTag(p.tag);
    const body = {
      tag_name: tag,
      name: String(p.name || tag),
      body: String(p.body || ""),
      draft: !!p.draft,
      prerelease: !!p.prerelease
    };
    const r = await gh("/repos/" + repo + "/releases", { method: "POST", body: body });
    if (!r.ok) return { ok: false, status: r.status, error: "创建 Release 失败（HTTP " + r.status + "）：" + ghMessage(r) };
    const rel = r.json || {};
    let asset = null;
    if (p.asset) {
      const file = path.resolve(String(p.asset));
      let st = null;
      try { st = fs.statSync(file); } catch (e) { fail("产物文件不存在：" + file); }
      if (!st || !st.isFile()) fail("产物不是文件：" + file);
      const buf = fs.readFileSync(file);
      const upload = String(rel.upload_url || "").replace(/\{[^}]*\}$/, "") + "?name=" + encodeURIComponent(path.basename(file));
      const up = await fetch(upload, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + TOKEN,
          "Content-Type": "application/octet-stream",
          "User-Agent": "WebToExeLhm-Connector"
        },
        body: buf
      });
      const upText = await up.text();
      let upJson = null;
      try { upJson = JSON.parse(upText); } catch (e) {}
      asset = { ok: up.ok, status: up.status, name: path.basename(file), url: upJson && (upJson.browser_download_url || upJson.url) };
      if (!up.ok) return { ok: false, status: up.status, error: "Release 已创建，但上传产物失败（HTTP " + up.status + "）", releaseUrl: rel.html_url, asset: asset };
    }
    return { ok: true, repo: repo, tag: tag, url: rel.html_url, asset: asset };
  } catch (e) {
    return { ok: false, error: scrub(String((e && e.message) || e)) };
  }
}
"###;

const GITHUB_PROMPT: &str = "你是平台的 GitHub 连接器。凭据由平台 DPAPI 保险箱保管，仅在调用时注入进程，你无需也不应回显 Token。可用动作：\
test（校验 Token）；status（查看仓库状态，需 cwd）；init（初始化仓库，需 cwd）；\
commit（暂存全部改动并提交，需 cwd + message）；push（推送 HEAD 到远端，需 cwd，可选 repo / branch）；\
release（创建 Release，需 tag，可选 repo / name / body / asset 上传单个产物）。\
调用方式：callApi({ action: \"push\", cwd: \"D:/proj\", repo: \"owner/repo\", branch: \"main\" })。\
cwd 必须是已存在的本地目录；repo 缺省时使用凭据里保存的默认仓库；Token 不会写入 git remote 配置。";

const S3_BODY: &str = r###"
const ACTIONS = ["test", "list", "upload", "presign", "url"];
const CONF = (() => { try { return JSON.parse(SECRET_RAW || "{}") || {}; } catch (e) { return {}; } })();
const AK = String(CONF.accessKeyId || "").trim();
const SK = String(CONF.secretAccessKey || "").trim();
const REGION = String(CONF.region || "us-east-1").trim();
const BUCKET = String(CONF.bucket || "").trim();
const ENDPOINT_RAW = String(CONF.endpoint || "").trim().replace(/\/+$/, "");
const PUBLIC_BASE = String(CONF.publicBaseUrl || "").trim().replace(/\/+$/, "");
const MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", pdf: "application/pdf", zip: "application/zip", json: "application/json",
  txt: "text/plain; charset=utf-8", html: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", wasm: "application/wasm", mp4: "video/mp4",
  apk: "application/vnd.android.package-archive", exe: "application/vnd.microsoft.portable-executable"
};

const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p) => String(p).split("/").map(enc).join("/");
const sha256hex = (d) => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
function amzDate(d) { return (d || new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }
function fail(message) { throw new Error(message); }
function origin() {
  try { return new URL(ENDPOINT_RAW); } catch (e) { fail("对象存储 endpoint 无效：" + ENDPOINT_RAW); }
}
function basePath() { return String(origin().pathname || "").replace(/\/+$/, ""); }
function bucketUri() { return (basePath() + "/" + BUCKET).replace(/\/+/g, "/"); }
function objectUri(key) {
  const k = String(key || "").replace(/^\/+/, "");
  return k ? bucketUri() + "/" + encPath(k) : bucketUri();
}
function canonQuery(qs) {
  const keys = Object.keys(qs || {}).filter((k) => qs[k] !== undefined && qs[k] !== null && qs[k] !== "");
  keys.sort();
  return keys.map((k) => enc(k) + "=" + enc(qs[k])).join("&");
}
function sign(opts) {
  const host = origin().host;
  const stamp = amzDate();
  const day = stamp.slice(0, 8);
  const headers = { host: host, "x-amz-content-sha256": opts.payloadHash, "x-amz-date": stamp };
  Object.keys(opts.extraHeaders || {}).forEach((k) => { headers[k.toLowerCase()] = String(opts.extraHeaders[k]); });
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => n + ":" + String(headers[n]).replace(/\s+/g, " ").trim() + "\n").join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [opts.method, opts.uri, opts.query || "", canonicalHeaders, signedHeaders, opts.payloadHash].join("\n");
  const scope = day + "/" + REGION + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonicalRequest)].join("\n");
  let k = hmac("AWS4" + SK, day);
  k = hmac(k, REGION);
  k = hmac(k, "s3");
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(stringToSign).digest("hex");
  return {
    url: origin().origin + opts.uri + (opts.query ? "?" + opts.query : ""),
    headers: Object.assign({}, opts.extraHeaders || {}, {
      Authorization: "AWS4-HMAC-SHA256 Credential=" + AK + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature,
      "x-amz-content-sha256": opts.payloadHash,
      "x-amz-date": stamp
    })
  };
}
async function http(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { ok: res.ok, status: res.status, json: json, text: String(text || "") };
}
function s3Message(r) {
  const msg = /<Message>([^<]*)<\/Message>/.exec(r.text || "");
  const code = /<Code>([^<]*)<\/Code>/.exec(r.text || "");
  return (code ? code[1] + "：" : "") + (msg ? msg[1] : (r.text || "").slice(0, 200));
}
function keysOf(xml) {
  const out = [];
  const re = /<Key>([^<]*)<\/Key>/g;
  let m;
  while ((m = re.exec(xml || ""))) out.push(m[1]);
  return out;
}
async function listObjects(p) {
  const query = { "list-type": "2", "max-keys": String(Math.min(1000, Math.max(1, Number(p.maxKeys) || 100))) };
  if (p.prefix) query.prefix = String(p.prefix);
  if (p.token) query["continuation-token"] = String(p.token);
  const s = sign({ method: "GET", uri: bucketUri(), query: canonQuery(query), payloadHash: sha256hex("") });
  return http(s.url, { method: "GET", headers: s.headers });
}
function publicUrl(key) {
  if (!PUBLIC_BASE) return null;
  return PUBLIC_BASE + "/" + encPath(String(key || "").replace(/^\/+/, ""));
}
function walkFiles(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walkFiles(full, out);
    else if (st.isFile()) out.push(full);
    if (out.length > 500) fail("单次最多上传 500 个文件，请分批或先打包");
  }
}
function pickKey(p, rootDir, file) {
  const prefix = String(p.prefix || "").replace(/^\/+|\/+$/g, "");
  const total = (Array.isArray(p.files) ? p.files.length : 0) + (p.path ? 1 : 0);
  let key = "";
  if (p.key && !rootDir && total === 1) key = String(p.key).replace(/^\/+/, "");
  else key = (rootDir ? path.relative(rootDir, file) : path.basename(file)).split(path.sep).join("/");
  return (prefix ? prefix + "/" : "") + key;
}
async function putFile(file, key) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).replace(/^\./, "").toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const s = sign({ method: "PUT", uri: objectUri(key), payloadHash: sha256hex(buf), extraHeaders: { "content-type": type } });
  const r = await http(s.url, { method: "PUT", headers: s.headers, body: buf });
  return { ok: r.ok, key: key, bytes: buf.length, status: r.status, url: publicUrl(key), error: r.ok ? null : s3Message(r) };
}
async function callApi(params) {
  const p = params || {};
  const action = String(p.action || "").trim();
  if (!action) return { ok: false, error: "请传 action（" + ACTIONS.join(" / ") + "）" };
  if (!AK || !SK || !BUCKET || !ENDPOINT_RAW) {
    return { ok: false, error: "未配置凭据：请在「扩展中心 → 连接器」保存 endpoint / bucket / region / AK / SK（仅存 DPAPI 保险箱）" };
  }
  if (ACTIONS.indexOf(action) < 0) return { ok: false, error: "未知 action：" + action };
  try {
    if (action === "test") {
      const r = await listObjects({ maxKeys: 1 });
      if (!r.ok) return { ok: false, status: r.status, error: "对象存储鉴权/连通失败（HTTP " + r.status + "）：" + s3Message(r) };
      return { ok: true, bucket: BUCKET, endpoint: ENDPOINT_RAW, sampleKeys: keysOf(r.text) };
    }
    if (action === "list") {
      const r = await listObjects(p);
      if (!r.ok) return { ok: false, status: r.status, error: "列对象失败（HTTP " + r.status + "）：" + s3Message(r) };
      const token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(r.text);
      return {
        ok: true,
        bucket: BUCKET,
        keys: keysOf(r.text),
        truncated: /<IsTruncated>true<\/IsTruncated>/.test(r.text),
        nextToken: token ? token[1] : null,
        publicBase: PUBLIC_BASE || null
      };
    }
    if (action === "upload") {
      const inputs = [];
      if (p.path) inputs.push(String(p.path));
      if (Array.isArray(p.files)) p.files.forEach((f) => inputs.push(String(f)));
      if (!inputs.length) fail("请提供 path（文件或目录）或 files 数组");
      const results = [];
      for (const item of inputs) {
        const abs = path.resolve(item);
        let st = null;
        try { st = fs.statSync(abs); } catch (e) { fail("文件不存在：" + abs); }
        if (st.isDirectory()) {
          const files = [];
          walkFiles(abs, files);
          if (!files.length) fail("目录为空：" + abs);
          for (const f of files) results.push(await putFile(f, pickKey(p, abs, f)));
        } else {
          results.push(await putFile(abs, pickKey(p, null, abs)));
        }
      }
      const uploaded = results.filter((r) => r.ok).length;
      return {
        ok: uploaded === results.length,
        bucket: BUCKET,
        uploaded: uploaded,
        failed: results.length - uploaded,
        results: results.slice(0, 100)
      };
    }
    if (action === "presign") {
      const key = String(p.key || "").replace(/^\/+/, "");
      if (!key) fail("请提供 key（对象路径）");
      const method = String(p.method || "GET").toUpperCase() === "PUT" ? "PUT" : "GET";
      const expires = Math.min(604800, Math.max(60, Math.floor(Number(p.expires) || 3600)));
      const uri = objectUri(key);
      const stamp = amzDate();
      const day = stamp.slice(0, 8);
      const scope = day + "/" + REGION + "/s3/aws4_request";
      const query = canonQuery({
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": AK + "/" + scope,
        "X-Amz-Date": stamp,
        "X-Amz-Expires": String(expires),
        "X-Amz-SignedHeaders": "host"
      });
      const canonicalRequest = [method, uri, query, "host:" + origin().host + "\n", "host", "UNSIGNED-PAYLOAD"].join("\n");
      const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256hex(canonicalRequest)].join("\n");
      let k = hmac("AWS4" + SK, day);
      k = hmac(k, REGION);
      k = hmac(k, "s3");
      k = hmac(k, "aws4_request");
      const signature = crypto.createHmac("sha256", k).update(stringToSign).digest("hex");
      return {
        ok: true,
        key: key,
        method: method,
        expires: expires,
        url: origin().origin + uri + "?" + query + "&X-Amz-Signature=" + signature
      };
    }
    if (!p.key) fail("请提供 key（对象路径）");
    if (!PUBLIC_BASE) fail("未配置公开访问基础 URL（publicBaseUrl）");
    return { ok: true, key: String(p.key), url: publicUrl(p.key) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
"###;

const S3_PROMPT: &str = "你是平台的对象存储连接器（S3 兼容，路径风格，已内置 AWS Signature V4 签名）。凭据由平台 DPAPI 保险箱保管，绝不出现在返回值里。可用动作：\
test（列 1 个对象验证连通与鉴权）；list（{ prefix?, maxKeys?, token? }）；\
upload（{ path: 文件或目录, key?, prefix?, files? }，目录会递归上传并保留相对路径）；\
presign（{ key, method?: GET|PUT, expires? } 生成预签名 URL）；url（{ key } 按 publicBaseUrl 生成公开链接）。\
调用方式：callApi({ action: \"upload\", path: \"D:/proj/dist/app.exe\", key: \"releases/app.exe\" })。\
Endpoint 支持 AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS 的 S3 兼容地址；bucket 走路径风格。";

/// 生成连接器适配器 index.mjs（get_system_prompt + callApi，JSON-RPC over stdio）。
fn connector_index_mjs(kind: &str) -> String {
    let (body, prompt) = match kind {
        "github" => (GITHUB_BODY, GITHUB_PROMPT),
        _ => (S3_BODY, S3_PROMPT),
    };
    let mut s = String::new();
    s.push_str("// 平台内置连接器适配器（自动生成，勿手改）。契约：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。\n");
    s.push_str("// 凭据：宿主 DPAPI 解密后仅注入本进程环境变量 WTE_PLUGIN_SECRET（JSON），绝不落盘、绝不打印。\n");
    s.push_str("import fs from \"node:fs\";\n");
    s.push_str("import path from \"node:path\";\n");
    s.push_str("import crypto from \"node:crypto\";\n");
    s.push_str("import { spawnSync } from \"node:child_process\";\n");
    s.push_str("import readline from \"node:readline\";\n");
    s.push_str("const SECRET_RAW = process.env.WTE_PLUGIN_SECRET || \"\";\n");
    s.push_str("const send = (o) => process.stdout.write(JSON.stringify(o) + \"\\n\");\n");
    s.push_str("const rl = readline.createInterface({ input: process.stdin, terminal: false });\n");
    s.push_str(body);
    s.push_str("\nconst SYSTEM_PROMPT = `");
    s.push_str(prompt);
    s.push_str("`;\n");
    s.push_str(
        r###"rl.on("line", async (line) => {
  let req;
  try { req = JSON.parse(line); } catch (e) { return; }
  const id = req.id;
  const method = String(req.method || "");
  try {
    let result;
    if (method === "get_system_prompt") result = { prompt: SYSTEM_PROMPT };
    else if (method === "callApi") result = await callApi(req.params || {});
    else result = { error: "unknown method: " + method };
    send({ id: id, result: result });
  } catch (e) {
    send({ id: id, error: { code: "CONNECTOR_FAILED", message: String((e && e.message) || e) } });
  }
});
"###,
    );
    s
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
    use std::sync::Mutex;

    /// 保存凭据会写真实 secrets 目录（固定插件 id），测试串行化避免互相覆盖。
    static SECRET_LOCK: Mutex<()> = Mutex::new(());

    fn now_ms() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }

    fn temp_base(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("wte-connector-{tag}-{}", now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn node_ok() -> bool {
        Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn git_ok() -> bool {
        Command::new("git")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// node 端到端测试串行化：全量并行时多个 node 子进程 + git 抢 CPU，
    /// 偶发读到半截帧（id 对不上 / EOF）。单跑必过、合跑必挂，就是这里的争用。
    /// 用 crate 级锁是因为 `commands::abort` 的用例会按白名单真实强杀 `node.exe`，
    /// 那把锁必须与它共用，否则 node 会在 commit 中途被杀（stderr 为空）。
    fn node_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::test_guard::node()
    }

    struct Rpc {
        child: Child,
        stdin: ChildStdin,
        out: BufReader<ChildStdout>,
        /// node 的 stderr 落到临时文件：子进程提前退出时要能说清原因，而不是只报「id 不匹配」。
        err_path: PathBuf,
    }

    impl Rpc {
        fn spawn(dir: &Path, secret: &str) -> Self {
            let err_path = dir.join("node-stderr.log");
            let err = std::fs::File::create(&err_path).expect("创建 node stderr 日志");
            let mut child = Command::new("node")
                .arg(dir.join("index.mjs"))
                .current_dir(dir)
                .env("WTE_PLUGIN_SECRET", secret)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::from(err))
                .spawn()
                .expect("spawn node adapter");
            let stdin = child.stdin.take().unwrap();
            let out = BufReader::new(child.stdout.take().unwrap());
            Rpc {
                child,
                stdin,
                out,
                err_path,
            }
        }

        fn call(&mut self, id: u64, params: Value) -> Value {
            let req = serde_json::json!({
                "id": id,
                "method": "callApi",
                "params": params,
            });
            writeln!(self.stdin, "{}", req).unwrap();
            self.stdin.flush().unwrap();
            // 只认 id 匹配的 JSON 帧：node 冷启动偶尔会先吐一行告警，跳过它而不是让整条链路失败。
            loop {
                let mut line = String::new();
                let n = self.out.read_line(&mut line).expect("读 node stdout 失败");
                if n == 0 {
                    let diag = std::fs::read_to_string(&self.err_path).unwrap_or_default();
                    panic!("node 适配器提前退出（请求 id={id}），stderr：{diag}");
                }
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if v["id"].as_u64() != Some(id) {
                    continue;
                }
                return v["result"].clone();
            }
        }
    }

    impl Drop for Rpc {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    fn presets_are_builtin_and_offline() {
        let list = connector_presets();
        assert_eq!(list.len(), 2, "内置两个连接器：GitHub / S3 对象存储");
        assert_eq!(list[0].id, "github");
        assert_eq!(list[0].plugin_id, "connector-github");
        assert!(list[0].actions.contains(&"push"));
        assert!(list[0]
            .fields
            .iter()
            .any(|f| f.key == "token" && f.secret && f.required));
        assert_eq!(list[1].id, "s3");
        assert_eq!(list[1].plugin_id, "connector-s3");
        assert!(list[1]
            .fields
            .iter()
            .any(|f| f.key == "secretAccessKey" && f.secret));
    }

    #[test]
    fn save_requires_required_fields_and_keeps_existing_secret() {
        let _guard = SECRET_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = temp_base("save");
        let mut cfg = Map::new();
        cfg.insert(
            "token".into(),
            Value::String("ghp_connector_test_123".into()),
        );
        let info = save_connector_in(&base, "github", &cfg).expect("保存应成功");
        assert_eq!(info.id, "connector-github");
        assert_eq!(info.plugin_type, "api");
        assert_eq!(info.signature_status, "local", "宿主本地生成应写入 local 回执");

        // 清单：连接器形态 + 密钥引用，且绝无明文 Token
        let raw =
            std::fs::read_to_string(base.join("connector-github").join("plugin.json")).unwrap();
        assert!(
            !raw.contains("ghp_connector_test_123"),
            "plugin.json 不允许出现明文 Token"
        );
        let m: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(m["apiKind"], "connector");
        assert_eq!(m["connectorKind"], "github");
        assert_eq!(m["credentialKind"], "dpapi");
        assert_eq!(m["runtime"], "node");

        // 适配器：动作齐全 + 不内嵌密钥
        let adapter =
            std::fs::read_to_string(base.join("connector-github").join("index.mjs")).unwrap();
        for token in [
            "get_system_prompt",
            "\"push\"",
            "\"release\"",
            "extraheader",
            "WTE_PLUGIN_SECRET",
        ] {
            assert!(adapter.contains(token), "适配器应包含 {token}");
        }
        assert!(!adapter.contains("ghp_connector_test_123"));

        // 留空 = 沿用旧值（改分支不该要求重填 Token）
        let mut cfg2 = Map::new();
        cfg2.insert("branch".into(), Value::String("main".into()));
        save_connector_in(&base, "github", &cfg2).expect("留空 Token 应沿用旧值");
        let stored = crate::commands::plugins::secret_load("connector-github").unwrap();
        let v: Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(v["token"], "ghp_connector_test_123");
        assert_eq!(v["branch"], "main");

        // 必填缺失且无旧值 → 明确拒绝
        crate::commands::plugins::secret_clear("connector-github");
        let e = save_connector_in(&base, "github", &Map::new()).unwrap_err();
        assert_eq!(e.code, "CONNECTOR_CONFIG");
        assert!(e.to_string().contains("Token"), "报错应指出字段：{e}");

        std::fs::remove_dir_all(&base).ok();
        crate::commands::plugins::secret_clear("connector-github");
    }

    #[test]
    fn save_rejects_invalid_s3_endpoint_and_bucket() {
        let _guard = SECRET_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = temp_base("s3-invalid");
        let mut cfg = Map::new();
        for (k, v) in [
            ("endpoint", "ftp://example.com"),
            ("bucket", "b"),
            ("region", "us-east-1"),
            ("accessKeyId", "AKIAX"),
            ("secretAccessKey", "SECRETX"),
        ] {
            cfg.insert(k.into(), Value::String(v.into()));
        }
        let e = save_connector_in(&base, "s3", &cfg).unwrap_err();
        assert_eq!(e.code, "CONNECTOR_CONFIG");
        assert!(
            e.to_string().contains("http"),
            "应拒绝非 http(s) endpoint：{e}"
        );

        cfg.insert(
            "endpoint".into(),
            Value::String("http://127.0.0.1:9000".into()),
        );
        cfg.insert("bucket".into(), Value::String("demo bad".into()));
        let e2 = save_connector_in(&base, "s3", &cfg).unwrap_err();
        assert!(
            e2.to_string().contains("Bucket"),
            "应拒绝含空格的 Bucket：{e2}"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn adapters_pass_node_syntax_check() {
        if !node_ok() {
            eprintln!("node 不在 PATH，跳过连接器适配器语法检查");
            return;
        }
        let _node = node_guard();
        for id in ["github", "s3"] {
            let base = temp_base(&format!("syntax-{id}"));
            let mut cfg = Map::new();
            if id == "github" {
                cfg.insert("token".into(), Value::String("t".into()));
            } else {
                for (k, v) in [
                    ("endpoint", "http://127.0.0.1:9000"),
                    ("bucket", "b"),
                    ("region", "us-east-1"),
                    ("accessKeyId", "AK"),
                    ("secretAccessKey", "SK"),
                ] {
                    cfg.insert(k.into(), Value::String(v.into()));
                }
            }
            let _guard = SECRET_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let info = save_connector_in(&base, id, &cfg).expect("应生成连接器插件");
            let out = Command::new("node")
                .arg("--check")
                .arg(base.join(&info.id).join("index.mjs"))
                .output()
                .expect("node --check 可执行");
            assert!(
                out.status.success(),
                "{id} 适配器语法错误：{}",
                String::from_utf8_lossy(&out.stderr)
            );
            crate::commands::plugins::secret_clear(&info.id);
            std::fs::remove_dir_all(&base).ok();
        }
    }

    /// 真实 Node 适配器：凭据缺失 → 明确拒绝且不回显密钥。
    #[test]
    fn adapter_rejects_missing_credential() {
        if !node_ok() {
            eprintln!("node 不在 PATH，跳过缺失凭据测试");
            return;
        }
        let base = temp_base("no-secret");
        let info = write_plugin(&base, &CONNECTORS[0], true).unwrap();
        let _node = node_guard();
        let mut rpc = Rpc::spawn(&base.join(&info.id), "");
        let r = rpc.call(1, serde_json::json!({"action": "status", "cwd": "."}));
        assert_eq!(r["ok"], false, "无凭据必须拒绝：{r}");
        let err = r["error"].as_str().unwrap_or("");
        assert!(err.contains("未配置凭据"), "应提示未配置凭据：{err}");
        assert!(!err.contains("ghp_"), "错误信息不得包含任何令牌痕迹");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实 git 链路：init + commit，并校验 push 的参数校验先于任何网络动作。
    #[test]
    fn github_adapter_init_commit_and_push_validation() {
        if !node_ok() || !git_ok() {
            eprintln!("node/git 不在 PATH，跳过 GitHub 端到端");
            return;
        }
        const TOKEN: &str = "ghp_fake_token_for_test";
        let base = temp_base("gh-e2e");
        let repo_dir = base.join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let info = write_plugin(&base, &CONNECTORS[0], true).unwrap();
        let secret = serde_json::json!({ "token": TOKEN }).to_string();
        let _node = node_guard();
        let mut rpc = Rpc::spawn(&base.join(&info.id), &secret);

        let r = rpc.call(1, serde_json::json!({"action": "init", "cwd": repo_dir}));
        assert_eq!(r["ok"], true, "init 应成功：{r}");

        std::fs::write(repo_dir.join("hello.txt"), b"hello connector").unwrap();
        let r = rpc.call(
            2,
            serde_json::json!({"action": "commit", "cwd": repo_dir, "message": "test: connector"}),
        );
        assert_eq!(r["ok"], true, "commit 应成功：{r}");
        assert_eq!(r["committed"], true);
        assert!(!r.to_string().contains(TOKEN), "返回值不得包含 Token：{r}");

        // push 参数校验：坏 repo / 缺 cwd 都必须本地拒绝（不会真的联网）
        let r = rpc.call(
            3,
            serde_json::json!({"action": "push", "cwd": repo_dir, "repo": "bad repo"}),
        );
        assert_eq!(r["ok"], false);
        assert!(
            r["error"].as_str().unwrap_or("").contains("repo 格式无效"),
            "应本地拒绝坏 repo：{r}"
        );
        let r = rpc.call(4, serde_json::json!({"action": "push", "repo": "a/b"}));
        assert_eq!(r["ok"], false);
        assert!(
            r["error"].as_str().unwrap_or("").contains("cwd"),
            "缺 cwd 应明确拒绝：{r}"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实 Node 适配器 → 本地 S3 端点：校验 SigV4 头、payload hash、路径风格与预签名 URL。
    #[test]
    fn s3_adapter_signs_upload_and_presigns() {
        use sha2::{Digest, Sha256};
        if !node_ok() {
            eprintln!("node 不在 PATH，跳过 S3 端到端");
            return;
        }
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地端口");
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("接受连接");
            let mut buf: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 4096];
            let head_end = loop {
                let n = sock.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break 0;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
            let len = head
                .lines()
                .find(|l| l.to_lowercase().starts_with("content-length:"))
                .and_then(|l| l.split(':').nth(1))
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while buf.len() < head_end + len {
                let n = sock.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let body = buf[head_end..].to_vec();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .ok();
            (head, body)
        });

        const AK: &str = "AKIATESTCONNECTOR";
        const SK: &str = "SECRET-KEY-FOR-TEST";
        let base = temp_base("s3-e2e");
        let file = base.join("artifact.txt");
        std::fs::write(&file, b"hello s3 connector").unwrap();
        let info = write_plugin(&base, &CONNECTORS[1], true).unwrap();
        let secret = serde_json::json!({
            "endpoint": format!("http://{addr}"),
            "bucket": "demo-bucket",
            "region": "us-east-1",
            "accessKeyId": AK,
            "secretAccessKey": SK
        })
        .to_string();
        let _node = node_guard();
        let mut rpc = Rpc::spawn(&base.join(&info.id), &secret);

        let r = rpc.call(
            1,
            serde_json::json!({"action": "upload", "path": file, "key": "build/artifact.txt"}),
        );
        assert_eq!(r["ok"], true, "上传应成功：{r}");
        assert_eq!(r["uploaded"], 1);

        let (head, body) = server.join().expect("服务器线程");
        assert!(
            head.starts_with("PUT /demo-bucket/build/artifact.txt "),
            "应为路径风格 PUT：{head}"
        );
        assert!(
            head.contains(&format!("Credential={AK}/")),
            "应带 SigV4 Credential：{head}"
        );
        let hash = format!("{:x}", Sha256::digest(&body));
        assert!(
            head.to_lowercase()
                .contains(&format!("x-amz-content-sha256: {hash}")),
            "payload hash 应为正文 sha256：{head}"
        );
        assert_eq!(body, b"hello s3 connector");
        assert!(!head.contains(SK), "请求头绝不能带 Secret Access Key");

        let r = rpc.call(
            2,
            serde_json::json!({"action": "presign", "key": "build/artifact.txt", "expires": 600}),
        );
        assert_eq!(r["ok"], true, "预签名应成功：{r}");
        let url = r["url"].as_str().unwrap_or("");
        assert!(url.contains("X-Amz-Signature="), "应生成签名 URL：{url}");
        assert!(url.contains("X-Amz-Expires=600"));
        assert!(!url.contains(SK), "签名 URL 不得包含 Secret：{url}");
        assert!(
            url.starts_with(&format!("http://{addr}/demo-bucket/build/artifact.txt?")),
            "{url}"
        );

        std::fs::remove_dir_all(&base).ok();
    }

    /// 防御：适配器生成模板必须把 git 输出里的 Token 脱敏（源码级约束）。
    #[test]
    fn adapter_scrubs_token_from_git_output() {
        let adapter = connector_index_mjs("github");
        assert!(adapter.contains("function scrub"));
        assert!(adapter.contains("split(TOKEN).join(\"***\")"));
        assert!(adapter.contains("TOKEN_BASIC"));
        assert!(!adapter.contains("https://github.com/\" + repo + \".git?token"));
    }
}
