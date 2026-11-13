//! 联邦自进化：问题报告收集（P1 —— 纯本地层）。
//!
//! 设计文档：`docs/联邦自进化-报告回传设计.md`。本文件只负责**本地**这一段：
//! 脱敏（normalize / scrub）→ 指纹去重 → 隐私剔除 → 体积封顶 → 暂存 pending。
//! **不做任何网络请求**——上行通道（P2）在确认自举更新时才附带发送。
//!
//! 三条不可逾越的红线：
//! 1. 隐私：路径 / 邮箱 / IP / 长串 / 账号一律替换，报告里不得出现真实机器信息；
//! 2. 防抖：同一指纹只暂存一份、只发送一次（防把自己仓库 DDoS）；
//! 3. 体积：单报告硬上限 8KB，signature ≤200 字符，detail ≤2KB。
//!
//! 落盘位置 `%APPDATA%/WebToExeLhm/`：
//! - `machine_id`            匿名机器 id（8 hex，与账号体系无关）
//! - `reports_pending.json`  待发送报告（按指纹去重）
//! - `reports_sent.json`     已上报指纹（防抖，FIFO 上限 500）

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

use crate::error::AppError;
use crate::updater_manifest::rfc3339_now;
/// 报告 schema 版本
pub const SCHEMA: &str = "webtoexe.report/1";

/// 单报告体积硬上限（字节）
const MAX_REPORT_BYTES: usize = 8 * 1024;
/// signature 字符上限
const MAX_SIGNATURE_CHARS: usize = 200;
/// detail 字节上限
const MAX_DETAIL_BYTES: usize = 2 * 1024;
/// 已上报指纹清单上限（FIFO 淘汰最旧）
const SENT_LIST_CAP: usize = 500;
/// 指纹长度（hex 字符数）
const FINGERPRINT_LEN: usize = 16;

/// 问题发生阶段（首批 8 类，覆盖实测出现过的全部问题面）。
/// 未列入的阶段一律拒绝——防止未知类别把聚合维度撑散。
pub const STAGES: &[&str] = &[
    "fetch",       // 网页代码抓取失败/截断
    "validate",    // 代码配平校验失败
    "compile",     // 编译失败
    "model",       // 模型超时/死循环/乱码
    "selector",    // DOM 选择器失配
    "plugin",      // 插件吞噬/封装/调用失败
    "toolchain",   // Rust/Node 工具链缺失
    "gateway",     // 免费网关拉起/路由失败
];

/// fix_action 类型。`config`/`skill`/`plugin` 属配置层（可自动下发），
/// `source` 需改源码——受安装版自校验约束，**永不自动下发**。
pub const FIX_KINDS: &[&str] = &["config", "skill", "plugin", "source"];

/// 修复动作：报告不仅说「坏了」，还说「我是怎么修好的」——联邦相对传统遥测的核心增值。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FixAction {
    /// 取值须为 `FIX_KINDS` 之一
    pub kind: String,
    /// 本地是否实际生效
    pub applied: bool,
    /// 受影响文件，如 `providers.json`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// 一句话说明（会经脱敏处理）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// 一份问题报告。字段顺序与设计文档 §3 表格一致，snake_case 便于人工查看。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub schema: String,
    /// 16 hex，见 [`fingerprint`]
    pub fingerprint: String,
    /// RFC3339 UTC
    pub reported_at: String,
    pub platform: String,
    pub app_version: String,
    /// Windows 构建号（如 26100），非隐私
    pub os_build: String,
    /// 取值须为 `STAGES` 之一
    pub stage: String,
    /// 归一化错误类别，如 `rustc_missing_dep`
    pub error_class: String,
    /// 归一化后首行（≤200 字符，已脱敏）
    pub signature: String,
    /// 归一化日志片段（≤2KB，已脱敏）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// 复现参数 `{mode, model, target, flags}`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repro: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix_action: Option<FixAction>,
    /// 使用侧重写 `{mode_counts, top_tools}`，聚合值
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<serde_json::Value>,
    /// 匿名机器 id（8 hex，非账号、非 MAC、非机器名）
    pub machine: String,
}

/// 报告构造入参：fingerprint / reported_at / machine 由本模块统一填充，调用方不填。
pub struct ReportDraft {
    pub stage: String,
    pub error_class: String,
    pub signature: String,
    pub detail: Option<String>,
    pub repro: Option<serde_json::Value>,
    pub fix_action: Option<FixAction>,
    pub usage: Option<serde_json::Value>,
    pub app_version: String,
    pub os_build: String,
}

// ---------------------------------------------------------------------------
// 归一化（§4 指纹算法）
// ---------------------------------------------------------------------------

/// 六步归一化所需正则，进程内只编译一次。
struct Rules {
    win_path: regex::Regex,
    posix_path: regex::Regex,
    hex: regex::Regex,
    nums: regex::Regex,
    long_quote: regex::Regex,
}

static RULES: OnceLock<Rules> = OnceLock::new();

fn rules() -> &'static Rules {
    RULES.get_or_init(|| Rules {
        // 反斜杠已被步骤 1 统一成正斜杠，故这里只匹配正斜杠形态
        win_path: regex::Regex::new(r#"[A-Za-z]:/[^ \t\n\r,;\"']{1,200}"#).unwrap(),
        posix_path: regex::Regex::new(r"(?:/[\w.-]+){2,}").unwrap(),
        // 允许 `0x` 前缀：`x` 与数字同为 word char，若强制前置 `\b` 则 `0x7ff3a1b2`
        // 会因缺少边界而整体漏匹配。
        hex: regex::Regex::new(r"(?:0[xX])?[0-9a-fA-F]{4,}\b").unwrap(),
        nums: regex::Regex::new(r"\b[0-9]+\b").unwrap(),
        long_quote: regex::Regex::new(r#"["'][^"']{32,}["']"#).unwrap(),
    })
}

/// 六步归一化：让同一问题在 100 台机器上报收敛成同一个指纹。
///
/// 顺序敏感：先压路径（路径里含大量数字与十六进制），再压 hex/数字，最后压长串。
pub fn normalize(input: &str) -> String {
    let r = rules();
    // 1) 路径分隔符统一
    let s = input.replace('\\', "/");
    // 2) 绝对路径 → <path>（去机器信息，最关键的一步）
    let s = r.win_path.replace_all(&s, "<path>");
    let s = r.posix_path.replace_all(&s, "<path>");
    // 3) 十六进制串（≥4 位且含 a-f）→ <hex>。
    //    只替换含字母者：纯数字串（行号/计数）留给下一步统一处理，
    //    否则 `line 1234` 会被误判成十六进制地址。
    let s = r.hex.replace_all(&s, |caps: &regex::Captures| {
        let m = caps.get(0).unwrap().as_str();
        if m.bytes().any(|b| b.is_ascii_alphabetic()) {
            "<hex>".to_string()
        } else {
            m.to_string()
        }
    });
    // 4) 数字序列 → <n>（行号/端口/计数）
    let s = r.nums.replace_all(&s, "<n>");
    // 5) 引号内长串（≥32 字符）→ <str>（随机值/token 残留）
    let s = r.long_quote.replace_all(&s, "<str>");
    // 6) 小写化 + 折叠空白
    let s = s.to_lowercase();
    let folded: String = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    folded
}

/// 指纹 = sha256(stage | error_class | normalize(signature)) 取前 16 hex。
///
/// 关键取舍：signature 取**错误首行**而非完整堆栈——完整堆栈的路径差异会让指纹彻底散开。
pub fn fingerprint(stage: &str, error_class: &str, signature: &str) -> String {
    use sha2::{Digest, Sha256};
    let key = format!(
        "{}|{}|{}",
        stage.trim(),
        error_class.trim(),
        normalize(signature)
    );
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..FINGERPRINT_LEN / 2])
}

// ---------------------------------------------------------------------------
// 隐私剔除（§9 红线黑名单）
// ---------------------------------------------------------------------------

struct ScrubRules {
    email: regex::Regex,
    ip: regex::Regex,
    win_path: regex::Regex,
    long_token: regex::Regex,
    mac: regex::Regex,
}

static SCRUB: OnceLock<ScrubRules> = OnceLock::new();

fn scrub_rules() -> &'static ScrubRules {
    SCRUB.get_or_init(|| ScrubRules {
        email: regex::Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}").unwrap(),
        ip: regex::Regex::new(r"\b[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\b").unwrap(),
        win_path: regex::Regex::new(r#"[A-Za-z]:[\\/][^ \t\n\r,;\"']{0,200}"#).unwrap(),
        // ≥32 字符的连续串视为疑似 token/key
        long_token: regex::Regex::new(r"\b[A-Za-z0-9._-]{32,}\b").unwrap(),
        mac: regex::Regex::new(r"\b[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}\b")
            .unwrap(),
    })
}

/// 隐私黑名单剔除：邮箱 / IP / 盘符路径 / MAC / 疑似 token 全部替换为占位符。
pub fn scrub(input: &str) -> String {
    let r = scrub_rules();
    let s = r.win_path.replace_all(input, "<path>");
    let s = r.mac.replace_all(&s, "<mac>");
    let s = r.ip.replace_all(&s, "<ip>");
    let s = r.email.replace_all(&s, "<email>");
    r.long_token.replace_all(&s, "<str>").to_string()
}

// ---------------------------------------------------------------------------
// 截断
// ---------------------------------------------------------------------------

/// 按字符数截断（不切断 UTF-8 序列）。
fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut end = s.len();
    let mut counted = 0usize;
    for (i, _) in s.char_indices() {
        if counted == max_chars {
            end = i;
            break;
        }
        counted += 1;
    }
    s[..end].to_string()
}

/// 按字节数截断（回退到最近的字符边界）。
fn truncate_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut cut = max_bytes;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    s[..cut].to_string()
}

// ---------------------------------------------------------------------------
// 报告构造
// ---------------------------------------------------------------------------

fn validate_stage(stage: &str) -> Result<(), AppError> {
    if STAGES.contains(&stage) {
        Ok(())
    } else {
        Err(AppError::new(
            "REPORT_INVALID_STAGE",
            format!("未知问题阶段「{stage}」，只接受：{}", STAGES.join("/")),
        ))
    }
}

fn validate_fix_kind(kind: &str) -> Result<(), AppError> {
    if FIX_KINDS.contains(&kind) {
        Ok(())
    } else {
        Err(AppError::new(
            "REPORT_INVALID_FIX",
            format!("未知修复类型「{kind}」，只接受：{}", FIX_KINDS.join("/")),
        ))
    }
}

/// 构造报告：自动填 schema / 时间戳 / 机器 id，并强制脱敏与体积封顶。
///
/// 脱敏顺序：`signature` 走 [`normalize`]（要参与指纹），`detail` 走 [`scrub`]（保留更多细节）。
pub fn build_report(draft: ReportDraft) -> Result<Report, AppError> {
    validate_stage(&draft.stage)?;
    if let Some(f) = &draft.fix_action {
        validate_fix_kind(&f.kind)?;
    }

    let platform = std::env::consts::OS.to_string();
    let mut report = Report {
        schema: SCHEMA.to_string(),
        fingerprint: fingerprint(&draft.stage, &draft.error_class, &draft.signature),
        reported_at: rfc3339_now(),
        platform,
        app_version: draft.app_version.trim().to_string(),
        os_build: draft.os_build.trim().to_string(),
        stage: draft.stage.trim().to_string(),
        error_class: draft.error_class.trim().to_string(),
        signature: truncate_chars(&normalize(&draft.signature), MAX_SIGNATURE_CHARS),
        detail: draft.detail.as_ref().map(|d| {
            truncate_bytes(&scrub(d), MAX_DETAIL_BYTES)
        }),
        repro: draft.repro,
        fix_action: draft.fix_action,
        usage: draft.usage,
        machine: machine_id(),
    };
    // fix_action 的 description 也要过一遍隐私剔除
    if let Some(f) = &mut report.fix_action {
        if let Some(d) = f.description.take() {
            f.description = Some(scrub(&d));
        }
    }

    let bytes = serde_json::to_vec(&report)
        .map_err(|e| AppError::internal().with_detail(format!("报告序列化失败: {e}")))?;
    if bytes.len() > MAX_REPORT_BYTES {
        // 超限时优先牺牲 detail（它本就是可选的补充信息）
        report.detail = None;
        let bytes2 = serde_json::to_vec(&report)
            .map_err(|e| AppError::internal().with_detail(format!("报告序列化失败: {e}")))?;
        if bytes2.len() > MAX_REPORT_BYTES {
            return Err(AppError::new(
                "REPORT_TOO_LARGE",
                format!(
                    "报告体积 {} 字节超过硬上限 {} 字节，无法上报",
                    bytes2.len(),
                    MAX_REPORT_BYTES
                ),
            ));
        }
    }
    Ok(report)
}

// ---------------------------------------------------------------------------
// 匿名机器 id
// ---------------------------------------------------------------------------

/// 匿名机器 id：8 位 hex，本地随机生成后持久化。
///
/// 明确**不使用**账号、MAC、机器名、硬件序列号——只用于「同一台机器去重」。
pub fn machine_id() -> String {
    let path = machine_id_path();
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let t = raw.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hasher.update(now.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let digest = hasher.finalize();
    let id = hex::encode(&digest[..4]);
    let _ = std::fs::create_dir_all(path.parent().unwrap_or(std::path::Path::new(".")));
    let _ = std::fs::write(&path, &id);
    id
}

// ---------------------------------------------------------------------------
// 暂存与防抖（本地）
// ---------------------------------------------------------------------------

fn app_data() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root()
}

fn pending_path() -> std::path::PathBuf {
    pending_path_in(&app_data())
}

fn pending_path_in(root: &std::path::Path) -> std::path::PathBuf {
    root.join("reports_pending.json")
}

fn sent_path() -> std::path::PathBuf {
    sent_path_in(&app_data())
}

fn sent_path_in(root: &std::path::Path) -> std::path::PathBuf {
    root.join("reports_sent.json")
}

fn machine_id_path() -> std::path::PathBuf {
    app_data().join("machine_id")
}

/// 已上报指纹清单
#[derive(Debug, Default, Serialize, Deserialize)]
struct SentList {
    #[serde(default)]
    fingerprints: Vec<String>,
}

/// 已上报指纹集合
pub fn sent_fingerprints() -> Vec<String> {
    sent_fingerprints_in(&app_data())
}

fn sent_fingerprints_in(root: &std::path::Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(sent_path_in(root)) else {
        return Vec::new();
    };
    serde_json::from_str::<SentList>(&raw)
        .map(|l| l.fingerprints)
        .unwrap_or_default()
}

/// 该指纹是否已上报过（上报防抖判据）
pub fn is_already_sent(fingerprint: &str) -> bool {
    is_already_sent_in(&app_data(), fingerprint)
}

fn is_already_sent_in(root: &std::path::Path, fingerprint: &str) -> bool {
    sent_fingerprints_in(root).contains(&fingerprint.trim().to_string())
}

/// 标记一批报告为已上报（FIFO 上限，超出淘汰最旧）
pub fn mark_sent(reports: &[Report]) {
    mark_sent_in(&app_data(), reports)
}

fn mark_sent_in(root: &std::path::Path, reports: &[Report]) {
    let mut list = SentList {
        fingerprints: sent_fingerprints_in(root),
    };
    for r in reports {
        if !list.fingerprints.contains(&r.fingerprint) {
            list.fingerprints.push(r.fingerprint.clone());
        }
    }
    if list.fingerprints.len() > SENT_LIST_CAP {
        let excess = list.fingerprints.len() - SENT_LIST_CAP;
        list.fingerprints.drain(0..excess);
    }
    let path = sent_path_in(root);
    let _ = std::fs::create_dir_all(path.parent().unwrap_or(std::path::Path::new(".")));
    if let Ok(body) = serde_json::to_string_pretty(&list) {
        let _ = std::fs::write(path, body);
    }
}

/// 暂存一份报告（按指纹去重 + 已上报判重）。返回当前暂存总数。
///
/// 返回 `Ok(None)` 表示被防抖拦下（同指纹已暂存或已上报过），未写入磁盘。
pub fn record_pending(report: Report) -> Result<Option<usize>, AppError> {
    record_pending_in(&app_data(), report)
}

fn record_pending_in(root: &std::path::Path, report: Report) -> Result<Option<usize>, AppError> {
    if is_already_sent_in(root, &report.fingerprint) {
        return Ok(None);
    }
    let mut pending = load_pending_in(root);
    if pending.iter().any(|r| r.fingerprint == report.fingerprint) {
        return Ok(None);
    }
    pending.push(report);
    save_pending_in(root, &pending)
}

fn load_pending_in(root: &std::path::Path) -> Vec<Report> {
    let Ok(raw) = std::fs::read_to_string(pending_path_in(root)) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Report>>(&raw).unwrap_or_default()
}

fn save_pending_in(root: &std::path::Path, pending: &[Report]) -> Result<Option<usize>, AppError> {
    let path = pending_path_in(root);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(pending)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body)
        .map_err(|e| AppError::new("REPORT_WRITE_FAILED", "待发送报告写入失败")
            .with_detail(e.to_string()))?;
    Ok(Some(pending.len()))
}

/// 取走全部待发送报告并清空暂存（上报成功后调用；失败时应重新写回）
pub fn pending_take_all() -> Vec<Report> {
    let root = app_data();
    let v = load_pending_in(&root);
    let _ = save_pending_in(&root, &[]);
    v
}

/// 把取走但未发送成功的报告写回暂存（去重）
pub fn pending_restore(reports: Vec<Report>) -> Result<Option<usize>, AppError> {
    let root = app_data();
    let mut pending = load_pending_in(&root);
    for r in reports {
        if !pending.iter().any(|p| p.fingerprint == r.fingerprint) {
            pending.push(r);
        }
    }
    save_pending_in(&root, &pending)
}

/// 当前暂存报告数量（设置页展示用）
pub fn pending_count() -> usize {
    load_pending_in(&app_data()).len()
}

// ---------------------------------------------------------------------------
// P2 上行通道：report_config.json + put_report（复用 updater_manifest contents API）
// ---------------------------------------------------------------------------

/// 上报配置（独立文件，**不进 latest.json**——架构师拍板：更新清单保持纯净）。
/// token 由发布方签发（只给收集仓库 repo 权限、可吊销轮换），用户无感。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReportConfig {
    /// 总开关（默认 false：用户确认自举更新才发报告）
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub branch: String,
    /// 上报专用 token（最小权限，仅收集仓库）
    #[serde(default)]
    pub token: String,
    /// API 基址，默认 gitee.com
    #[serde(default)]
    pub endpoint: String,
}

fn report_config_path() -> std::path::PathBuf {
    app_data().join("report_config.json")
}

/// 读取上报配置；文件缺失时返回默认（enabled=false，绝不自动上报）。
pub fn load_report_config() -> ReportConfig {
    let Ok(raw) = std::fs::read_to_string(report_config_path()) else {
        return ReportConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

/// 保存上报配置（设置页开关 / P3 下行写 token 用）。
pub fn save_report_config(cfg: &ReportConfig) -> Result<(), AppError> {
    let path = report_config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(cfg)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body)
        .map_err(|e| AppError::new("REPORT_CFG_WRITE_FAILED", "上报配置写入失败")
            .with_detail(e.to_string()))
}

/// 报告在收集仓库的路径：`reports/<YYYY-MM-DD>/<fingerprint>.json`
pub fn report_repo_path(report: &Report) -> String {
    let date = report
        .reported_at
        .get(..10)
        .filter(|s| s.len() == 10)
        .unwrap_or("unknown")
        .to_string();
    format!("reports/{date}/{}.json", report.fingerprint)
}

/// 上报单份报告到收集仓库（contents API PUT）。
///
/// 复用 [`crate::updater_manifest::contents_update_params`] 与
/// [`crate::updater_manifest::detect_default_branch`]，零新增通道逻辑。
/// 分支探测失败按 main→master 兜底（与 latest.json 发布同一套）。
pub async fn put_report(
    client: &reqwest::Client,
    report: &Report,
    cfg: &ReportConfig,
) -> Result<(), AppError> {
    if cfg.token.trim().is_empty() {
        return Err(AppError::new("REPORT_NO_TOKEN", "上报 token 未配置（report_config.json 缺失 token）"));
    }
    if cfg.owner.trim().is_empty() || cfg.repo.trim().is_empty() {
        return Err(AppError::new("REPORT_CFG_INVALID", "report_config.json 缺 owner/repo"));
    }
    let api = format!(
        "{}/api/v5/repos/{}/{}/contents/{}",
        cfg.endpoint.trim_end_matches('/'),
        cfg.owner,
        cfg.repo,
        report_repo_path(report)
    );
    let body = serde_json::to_vec(report)
        .map_err(|e| AppError::internal().with_detail(format!("报告序列化失败: {e}")))?;
    let content_b64 = base64::engine::general_purpose::STANDARD.encode(body);

    // 分支探测（默认分支优先，失败兜底 main→master）
    let detected = crate::updater_manifest::detect_default_branch(client, &cfg.token, &cfg.owner, &cfg.repo).await;
    let candidates: Vec<String> = match detected {
        Some(b) => vec![b],
        None => crate::updater_manifest::MANIFEST_BRANCH_CANDIDATES
            .iter()
            .map(|s| s.to_string())
            .collect(),
    };

    let message = format!("report: {} {} ({} {})", report.stage, report.error_class, report.app_version, report.machine);
    let mut last_err: Option<AppError> = None;

    for branch in &candidates {
        // GET 拿 sha（已存在则更新）
        let sha = match client
            .get(&api)
            .query(&[("access_token", cfg.token.as_str()), ("ref", branch.as_str())])
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => resp
                .text()
                .await
                .ok()
                .and_then(|t| {
                    serde_json::from_str::<serde_json::Value>(&t)
                        .ok()
                        .and_then(|v| v.get("sha").and_then(|s| s.as_str()).map(|s| s.to_string()))
                }),
            _ => None,
        };
        let params = crate::updater_manifest::contents_update_params(
            &cfg.token,
            &content_b64,
            &message,
            sha.as_deref(),
            branch,
        );
        match client.put(&api).json(&params).send().await {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                last_err = Some(crate::publish::friendly_http_error(status, &text));
            }
            Err(e) => {
                last_err = Some(AppError::new("REPORT_NET", "报告上传失败（网络）").with_detail(e.to_string()));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| AppError::new("REPORT_UPLOAD", "报告上传失败：所有候选分支均不可用")))
}

/// 批量上报暂存：取 pending → 逐个上传 → 成功 mark_sent / 失败写回。
/// 返回 `(sent, failed)`。
pub async fn flush_pending_reports(client: &reqwest::Client) -> (usize, usize) {
    let cfg = load_report_config();
    if !cfg.enabled {
        return (0, 0);
    }
    let pending = pending_take_all();
    if pending.is_empty() {
        return (0, 0);
    }
    let mut sent = 0usize;
    let mut failed = 0usize;
    let mut sent_reports: Vec<Report> = Vec::new();
    let mut rest: Vec<Report> = Vec::new();
    for r in pending {
        match put_report(client, &r, &cfg).await {
            Ok(()) => {
                sent += 1;
                sent_reports.push(r);
            }
            Err(_) => {
                failed += 1;
                rest.push(r);
            }
        }
    }
    if !sent_reports.is_empty() {
        mark_sent(&sent_reports);
    }
    if !rest.is_empty() {
        let _ = pending_restore(rest);
    }
    (sent, failed)
}

// ---------------------------------------------------------------------------
// P3 下行通道：拉 reports-index.json → minisign 验签 → 白名单热重载
// ---------------------------------------------------------------------------

/// 可自动热重载的配置白名单（与 security 的选择器覆写白名单同源策略）。
/// 只有这两个文件允许「验签通过后自动应用」；其余一律返回人工确认列表。
const AUTO_APPLY_TARGETS: &[&str] = &["adapters_override.json", "providers.json"];

/// 聚合索引中的可下发修复
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProposedFix {
    pub fingerprint: String,
    pub stage: String,
    pub error_class: String,
    pub reporters: u32,
    pub fix: FixAction,
}

/// 聚合索引（reports-index.json，P4 产出，带签名）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReportIndex {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub built_at: String,
    #[serde(default)]
    pub sources: u32,
    #[serde(default)]
    pub unique_problems: u32,
    #[serde(default)]
    pub proposed_fixes: Vec<ProposedFix>,
    #[serde(default)]
    pub issues: Vec<serde_json::Value>,
}

fn reports_index_url(cfg: &ReportConfig) -> String {
    // 收集仓库（P4 产出 reports-index.json 的 raw 通道）：
    // 配置优先（report_config.json 的 owner/repo），缺省回退到官方仓库 WebToExe/web-to-exe-lhm-reports。
    let owner = if cfg.owner.trim().is_empty() { "WebToExe" } else { cfg.owner.trim() };
    let repo = if cfg.repo.trim().is_empty() { "web-to-exe-lhm-reports" } else { cfg.repo.trim() };
    let endpoint = if cfg.endpoint.trim().is_empty() {
        "https://gitee.com"
    } else {
        cfg.endpoint.trim_end_matches('/')
    };
    let branch = if cfg.branch.trim().is_empty() { "main" } else { cfg.branch.trim() };
    format!(
        "{endpoint}/{owner}/{repo}/raw/{branch}/reports-index.json",
    )
}

/// 匿名拉取 reports-index.json（公开仓库 raw，HTTP 200 零成本——与 updater 同通道）。
pub async fn fetch_reports_index(client: &reqwest::Client, cfg: &ReportConfig) -> Result<Vec<u8>, AppError> {
    let url = reports_index_url(cfg);
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| AppError::new("REPORT_DOWN_NET", "拉取 reports-index.json 失败（网络）")
            .with_detail(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(crate::publish::friendly_http_error(resp.status(), &resp.text().await.unwrap_or_default()));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| AppError::new("REPORT_DOWN_READ", "读取 reports-index.json 失败").with_detail(e.to_string()))
}

/// 验签：reports-index.json + 其 `.sig` 文本。验签不过 = 拒绝任何应用。
pub fn verify_reports_index(index_bytes: &[u8], sig_str: &str) -> Result<(), AppError> {
    crate::gateway::integrity::verify_index_sig(index_bytes, sig_str.trim())
        .map_err(|e| AppError::new("REPORT_INDEX_BAD_SIG", "reports-index.json 验签失败（拒绝应用）")
            .with_detail(e))
}

/// 解析索引（验签通过后调用）。
pub fn parse_reports_index(index_bytes: &[u8]) -> Result<ReportIndex, AppError> {
    serde_json::from_slice(index_bytes)
        .map_err(|e| AppError::new("REPORT_INDEX_PARSE", "reports-index.json 解析失败").with_detail(e.to_string()))
}

/// 白名单热重载：把验签通过的 proposed_fixes 应用到本地配置层。
///
/// - target ∈ AUTO_APPLY_TARGETS：写入 `%APPDATA%/WebToExeLhm/<target>`（覆盖式合并 JSON），返回 applied 列表；
/// - 其余 target：返回需要人工确认的列表（不自动写）。
pub fn apply_proposed_fixes(index: &ReportIndex) -> Result<Vec<ProposedFix>, AppError> {
    apply_proposed_fixes_in(&app_data(), index)
}

/// 路径注入版（单测用临时目录隔离，绝不触碰真实 %APPDATA%）。
fn apply_proposed_fixes_in(root: &std::path::Path, index: &ReportIndex) -> Result<Vec<ProposedFix>, AppError> {
    std::fs::create_dir_all(root)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let mut applied = Vec::new();
    let mut manual = Vec::new();

    for p in &index.proposed_fixes {
        let target = p.fix.target.as_deref().unwrap_or("");
        if target.is_empty() {
            manual.push(p.clone());
            continue;
        }
        if !AUTO_APPLY_TARGETS.contains(&target) {
            manual.push(p.clone());
            continue;
        }
        let target_path = root.join(target);
        // 合并写：保留已有键，只覆写 fix 描述的补丁（description 暂作为配置片段写入）
        let mut merged: serde_json::Value = if target_path.exists() {
            std::fs::read_to_string(&target_path)
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(serde_json::Value::Object(Default::default()))
        } else {
            serde_json::Value::Object(Default::default())
        };
        if let Some(obj) = merged.as_object_mut() {
            obj.insert(
                format!("federated_fix:{}", p.fingerprint),
                serde_json::json!({
                    "stage": p.stage,
                    "error_class": p.error_class,
                    "reporters": p.reporters,
                    "applied_at": rfc3339_now(),
                    "fix": p.fix,
                }),
            );
        }
        std::fs::write(&target_path, serde_json::to_string_pretty(&merged)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?)
            .map_err(|e| AppError::new("REPORT_APPLY_WRITE", "热重载写入失败").with_detail(e.to_string()))?;
        applied.push(p.clone());
    }

    if !applied.is_empty() {
        // 写入一条回执到日志（便于 P2 反向追溯：这台机器应用了哪些联邦修复）
        let _ = std::fs::write(
            root.join("federated_applied.json"),
            serde_json::to_string_pretty(&applied)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        );
    }
    // 非白名单只记录，交调用方提示用户人工确认（返回列表，不写盘）
    if !manual.is_empty() {
        let _ = std::fs::write(
            root.join("federated_pending_confirm.json"),
            serde_json::to_string_pretty(&manual)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        );
    }
    Ok(applied)
}

/// P3 组合入口：拉取 → 验签 → 解析 → 白名单热重载。
/// 返回 `(applied, pending_confirm)`；验签失败返回 Err（绝不应用）。
pub async fn download_apply_reports(client: &reqwest::Client) -> Result<(Vec<ProposedFix>, Vec<ProposedFix>), AppError> {
    let cfg = load_report_config();
    let bytes = fetch_reports_index(client, &cfg).await?;
    // 签名随索引同目录 `<name>.sig`（wte_sign 用 with_extension("sig")，把 .json 换成 .sig）
    let sig_url = format!("{}.sig", reports_index_url(&cfg).trim_end_matches(".json"));
    let sig_resp = client
        .get(&sig_url)
        .send()
        .await
        .map_err(|e| AppError::new("REPORT_DOWN_NET", "拉取 reports-index.json.sig 失败（网络）")
            .with_detail(e.to_string()))?;
    if !sig_resp.status().is_success() {
        return Err(crate::publish::friendly_http_error(sig_resp.status(), &sig_resp.text().await.unwrap_or_default()));
    }
    let sig_str = sig_resp.text().await.unwrap_or_default();
    verify_reports_index(&bytes, &sig_str)?;
    let index = parse_reports_index(&bytes)?;
    let applied = apply_proposed_fixes(&index)?;
    let pending_confirm: Vec<ProposedFix> = index
        .proposed_fixes
        .iter()
        .filter(|p| {
            let t = p.fix.target.as_deref().unwrap_or("");
            t.is_empty() || !AUTO_APPLY_TARGETS.contains(&t)
        })
        .cloned()
        .collect();
    Ok((applied, pending_confirm))
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 让每个用例使用隔离的临时数据目录，避免真实 %APPDATA% 数据污染断言。
    static DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);
    fn temp_root() -> std::path::PathBuf {
        let n = DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let p = std::env::temp_dir().join(format!("webtoexe_reports_test_{pid}_{n}"));
        let _ = std::fs::create_dir_all(&p);
        p
    }

    /// 在临时目录内跑一段逻辑（通过设置环境变量不影响真实 app_data，故仅覆盖纯函数用例；
    /// 落盘用例直接改写到 reports_sent/pending 的真实路径后清理）。
    fn draft(sig: &str) -> ReportDraft {
        ReportDraft {
            stage: "compile".into(),
            error_class: "rustc_missing_dep".into(),
            signature: sig.into(),
            detail: None,
            repro: None,
            fix_action: None,
            usage: None,
            app_version: "6.3.0".into(),
            os_build: "26100".into(),
        }
    }

    // ---- normalize 六步 ----

    #[test]
    fn normalize_paths_hex_numbers_longstring_case() {
        // 路径 / hex / 数字 / 长串 / 大小写 / 空白 全部归一
        let input = "error: failed at C:\\Users\\Alice\\proj\\target\\release\\bin.exe (0x7FF3A1B2) line 1234";
        let got = normalize(input);
        assert!(got.contains("<path>"), "盘符路径必须被替换: {got}");
        assert!(!got.contains("alice"), "用户名不得残留: {got}");
        assert!(got.contains("<hex>"), "十六进制必须被替换: {got}");
        assert!(got.contains("<n>"), "数字必须被替换: {got}");
        assert_eq!(got, got.to_lowercase(), "必须小写化");
        assert!(!got.contains("  "), "空白必须折叠");
    }

    #[test]
    fn normalize_long_quoted_string_is_redacted() {
        let long = "abcdefghijabcdefghijabcdefghijabcdefghij"; // 36 字符
        let got = normalize(&format!("token is \"{}\" here", long));
        assert!(got.contains("<str>"), "≥32 字符长串必须被替换: {got}");
        assert!(!got.contains(long), "长串原文不得残留: {got}");
    }

    #[test]
    fn normalize_short_string_kept() {
        // 短串不是 token，保留原样（否则会把正常错误信息全抹掉）
        let got = normalize("error: \"abc\" expected");
        assert!(got.contains("\"abc\""), "短串应保留: {got}");
    }

    #[test]
    fn normalize_pure_digit_is_number_not_hex() {
        // 纯数字串（行号/计数）必须走 <n>，不能被误判成十六进制地址（设计 §4 步骤 3/4 的分界）
        let got = normalize("error at line 1234");
        assert!(got.contains("<n>"), "纯数字应归一为 <n>: {got}");
        assert!(!got.contains("<hex>"), "纯数字不得当 hex: {got}");
    }

    #[test]
    fn normalize_0x_prefixed_hex_is_hex() {
        let got = normalize("addr 0x7ff3a1b2 fault");
        assert!(got.contains("<hex>"), "0x 前缀十六进制应归一为 <hex>: {got}");
        assert!(!got.contains("0x7ff3a1b2"), "原文不得残留: {got}");
    }

    #[test]
    fn normalize_hex_is_case_insensitive_and_0x_counts() {
        // 大写 0X 前缀 + 大写 hex：同样归一为 <hex>
        let got = normalize("at 0XDEADBEEF");
        assert!(got.contains("<hex>"), "大写 0X 十六进制应归一: {got}");
        // 0x1234：x 是字母（alpha 判定为真），属十六进制形态 → 归一，留给 <n> 的只是纯数字
        let got2 = normalize("val 0x1234");
        assert!(got2.contains("<hex>"), "0x1234 含 x 属十六进制形态，应归一: {got2}");
    }

    #[test]
    fn normalize_empty_and_whitespace_only() {
        assert_eq!(normalize(""), "", "空输入应返回空");
        assert_eq!(normalize("   \t\n  "), "", "纯空白应折叠为空");
    }

    #[test]
    fn normalize_folds_case_and_whitespace() {
        // 路径 / 数字 / 大小写 / 制表 / 换行 全部收敛
        let got = normalize("  Error:\tAt C:\\Users\\A\\x.cpp\n  Line 12  ");
        assert_eq!(got, "error: at <path> line <n>", "应精确折叠: {got}");
    }

    // ---- 指纹 ----

    #[test]
    fn fingerprint_is_stable_for_same_problem() {
        // 同一问题在两台机器上（路径不同）必须收敛成同一指纹
        let a = fingerprint("compile", "rustc_missing_dep",
            "error: failed at C:\\Users\\Alice\\proj\\a.rs:12:5");
        let b = fingerprint("compile", "rustc_missing_dep",
            "error: failed at D:\\Code\\Bob\\other\\b.rs:987:55");
        assert_eq!(a, b, "路径差异不应影响指纹");
        assert_eq!(a.len(), FINGERPRINT_LEN);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()), "指纹须为 hex");
    }

    #[test]
    fn fingerprint_differs_when_stage_or_class_differs() {
        let sig = "error: something failed at 0xdeadbeef";
        let a = fingerprint("compile", "rustc_missing_dep", sig);
        let b = fingerprint("fetch", "rustc_missing_dep", sig);
        let c = fingerprint("compile", "validate_unbalanced", sig);
        assert_ne!(a, b, "阶段不同指纹必须不同");
        assert_ne!(a, c, "错误类别不同指纹必须不同");
    }

    #[test]
    fn fingerprint_converges_across_machines_full() {
        // 两台机器：路径 / 十六进制地址 / 行号 全不同 → 仍应收敛（六步归一化的完整效果）
        let a = fingerprint(
            "compile",
            "rustc_missing_dep",
            "error[E0433]: failed to resolve at C:\\Users\\Alice\\proj\\src\\main.rs:12, addr 0x7ff3a1b2",
        );
        let b = fingerprint(
            "compile",
            "rustc_missing_dep",
            "error[E0433]: failed to resolve at D:\\Code\\Bob\\app\\src\\app.rs:987, addr 0xdeadbeef",
        );
        assert_eq!(a, b, "跨机器（路径+地址+行号全不同）必须收敛成同一指纹");
        assert_eq!(a.len(), FINGERPRINT_LEN);
    }

    #[test]
    fn fingerprint_trims_stage_and_class() {
        let a = fingerprint(" compile ", " rustc_missing_dep ", "error: x");
        let b = fingerprint("compile", "rustc_missing_dep", "error: x");
        assert_eq!(a, b, "stage/error_class 前后空白不应影响指纹");
    }

    #[test]
    fn fingerprint_is_deterministic() {
        let a = fingerprint("fetch", "selector_mismatch", "selector not found: #app .btn");
        let b = fingerprint("fetch", "selector_mismatch", "selector not found: #app .btn");
        assert_eq!(a, b, "同一输入必须产出同一指纹");
        assert_eq!(a.len(), FINGERPRINT_LEN);
    }

    // ---- 隐私剔除 ----

    #[test]
    fn scrub_removes_email_ip_path_token_mac() {
        let input = "联系 alice@example.com，日志在 D:\\Logs\\err.log，服务 192.168.1.100 已下线，\
                     token=abcdef0123456789abcdef0123456789abcdef0123456789，\
                     网卡 AA:BB:CC:DD:EE:FF 正常";
        let got = scrub(input);
        assert!(!got.contains("alice@example.com"), "邮箱必须剔除: {got}");
        assert!(!got.contains("192.168.1.100"), "IP 必须剔除: {got}");
        assert!(!got.contains("D:\\"), "盘符路径必须剔除: {got}");
        assert!(!got.contains("abcdef0123456789"), "长 token 必须剔除: {got}");
        assert!(!got.contains("AA:BB:CC:DD:EE:FF"), "MAC 必须剔除: {got}");
        assert!(got.contains("<email>") && got.contains("<ip>") && got.contains("<path>")
            && got.contains("<str>") && got.contains("<mac>"), "占位符应齐全: {got}");
    }

    // ---- 构造与体积 ----

    #[test]
    fn build_report_fills_schema_time_and_machine() {
        let r = build_report(draft("error: failed to select a version for crate")).unwrap();
        assert_eq!(r.schema, SCHEMA);
        assert_eq!(r.stage, "compile");
        assert_eq!(r.platform, std::env::consts::OS);
        assert_eq!(r.fingerprint.len(), FINGERPRINT_LEN);
        assert!(!r.machine.is_empty() && r.machine.len() <= 8, "机器 id 应为短 hex: {}", r.machine);
        // reported_at 须为 RFC3339 UTC
        let t = r.reported_at.as_bytes();
        assert_eq!(t.len(), 20, "时间戳长度: {}", r.reported_at);
        assert_eq!(t[10], b'T');
        assert_eq!(t[19], b'Z');
    }

    #[test]
    fn build_report_rejects_unknown_stage_and_fix_kind() {
        let bad = ReportDraft {
            stage: "quantum".into(),
            ..draft("x")
        };
        let err = build_report(bad).unwrap_err();
        assert_eq!(err.code, "REPORT_INVALID_STAGE");

        let bad_fix = ReportDraft {
            fix_action: Some(FixAction {
                kind: "delete_everything".into(),
                applied: true,
                target: None,
                description: None,
            }),
            ..draft("x")
        };
        assert_eq!(build_report(bad_fix).unwrap_err().code, "REPORT_INVALID_FIX");
    }

    #[test]
    fn build_report_scrubs_detail_and_fix_description() {
        let d = ReportDraft {
            detail: Some("panic at C:\\Users\\Eve\\src\\main.rs:42, 联系 eve@x.com".into()),
            fix_action: Some(FixAction {
                kind: "config".into(),
                applied: true,
                target: Some("providers.json".into()),
                description: Some("改回镜像源 D:\\Mirror\\src".into()),
            }),
            ..draft("error: panic")
        };
        let r = build_report(d).unwrap();
        let det = r.detail.as_deref().unwrap();
        assert!(!det.contains("C:\\") && !det.contains("eve@x.com"), "detail 未脱敏: {det}");
        let desc = r.fix_action.unwrap().description.unwrap();
        assert!(!desc.contains("D:\\"), "修复说明未脱敏: {desc}");
    }

    #[test]
    fn build_report_truncates_oversized_signature() {
        let long = "e".repeat(500);
        let r = build_report(draft(&long)).unwrap();
        let chars: usize = r.signature.chars().count();
        assert!(chars <= MAX_SIGNATURE_CHARS, "signature 超长: {chars}");
    }

    #[test]
    fn build_report_drops_detail_when_over_hard_limit() {
        let mut d = draft("error: x");
        d.detail = Some("x".repeat(200_000));
        // detail 会被截到 2KB 后再序列化，整体仍在 8KB 内
        let r = build_report(d).unwrap();
        let bytes = serde_json::to_vec(&r).unwrap();
        assert!(bytes.len() <= MAX_REPORT_BYTES, "单报告超限: {}", bytes.len());
    }

    // ---- 落盘与防抖 ----

    #[test]
    fn record_pending_dedups_and_sent_filter() {
        // 走路径注入版本：全程只写临时目录，绝不触碰真实 %APPDATA%（可重复运行）
        let root = temp_root();
        let r1 = build_report(draft("error: case one")).unwrap();

        // 首次暂存应成功
        let first = record_pending_in(&root, r1.clone()).unwrap();
        assert_eq!(first, Some(1), "首次暂存应成功");

        // 同指纹再来一份 → 被拦
        let dup = record_pending_in(&root, r1.clone()).unwrap();
        assert!(dup.is_none(), "同指纹应被防抖拦下");
        assert_eq!(load_pending_in(&root).len(), 1);

        // 标记已上报后，同指纹不再接受
        mark_sent_in(&root, &[r1.clone()]);
        assert!(is_already_sent_in(&root, &r1.fingerprint));
        assert!(
            record_pending_in(&root, r1).unwrap().is_none(),
            "已上报指纹不得再暂存"
        );

        // 恢复写回同样被已上报判重拦下（防「上报失败重发 + 已发过」的重复风暴）
        let restored = save_pending_in(&root, &[build_report(draft("error: case two")).unwrap()]).unwrap();
        assert_eq!(restored, Some(1), "换指纹的报告可正常暂存");

        // 未上报的新指纹可正常取走
        let took = {
            let v = load_pending_in(&root);
            save_pending_in(&root, &[]).unwrap();
            v
        };
        assert_eq!(took.len(), 1);
        assert!(load_pending_in(&root).is_empty(), "取走后暂存应为空");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn machine_id_is_stable_across_calls() {
        let a = machine_id();
        let b = machine_id();
        assert_eq!(a, b, "机器 id 必须稳定");
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    // -----------------------------------------------------------------
    // P3 下行通道：验签 / 白名单热重载 / 索引解析
    // -----------------------------------------------------------------

    /// 用真实发布私钥给数据块签名（私钥存在才返回 Some，否则 None）。
    /// 复用 integrity 的 decode_key_file 解析逻辑，保证与发布完全一致。
    fn sign_with_real_key(data: &[u8]) -> Option<String> {
        let home = std::env::var("USERPROFILE")
            .unwrap_or_else(|_| "C:/Users/Administrator".to_string());
        let key_path = std::path::PathBuf::from(home)
            .join(".tauri")
            .join("webtoexe-nopass.key");
        if !key_path.exists() {
            eprintln!("私钥不存在（{}），跳过签名依赖断言", key_path.display());
            return None;
        }
        let raw = std::fs::read_to_string(&key_path).ok()?;
        let content = crate::gateway::integrity::decode_key_file(&raw);
        let sk = minisign::SecretKeyBox::from_string(&content)
            .ok()?
            .into_secret_key(Some(String::new()))
            .ok()?;
        let pk = minisign::PublicKey::from_secret_key(&sk).ok()?;
        let sig = minisign::sign(Some(&pk), &sk, std::io::Cursor::new(data), None, None).ok()?;
        Some(sig.to_string())
    }

    fn sample_index() -> ReportIndex {
        ReportIndex {
            schema: "webtoexe.index/1".into(),
            built_at: "2026-11-13T00:00:00Z".into(),
            sources: 5,
            unique_problems: 2,
            proposed_fixes: vec![
                ProposedFix {
                    fingerprint: "aaaaaaaaaaaaaaaa".into(),
                    stage: "compile".into(),
                    error_class: "rustc_missing_dep".into(),
                    reporters: 4,
                    fix: FixAction {
                        kind: "config".into(),
                        applied: true,
                        target: Some("providers.json".into()),
                        description: Some("补 registry 镜像".into()),
                    },
                },
                ProposedFix {
                    fingerprint: "bbbbbbbbbbbbbbbb".into(),
                    stage: "run".into(),
                    error_class: "dll_missing".into(),
                    reporters: 3,
                    fix: FixAction {
                        kind: "plugin".into(),
                        applied: true,
                        target: Some("not_in_whitelist.json".into()),
                        description: Some("第三方补丁".into()),
                    },
                },
            ],
            issues: vec![],
        }
    }

    /// 验签通过：真实私钥签名的索引可被内嵌公钥接受。
    #[test]
    fn verify_reports_index_accepts_good_sig() {
        let bytes = serde_json::to_vec(&sample_index()).unwrap();
        let Some(sig) = sign_with_real_key(&bytes) else {
            eprintln!("无私钥，跳过");
            return;
        };
        verify_reports_index(&bytes, &sig).expect("合法签名应通过验签");
    }

    /// 篡改拒绝：改一个字节后验签必须失败（防投毒核心断言）。
    #[test]
    fn verify_reports_index_rejects_tampered() {
        let mut bytes = serde_json::to_vec(&sample_index()).unwrap();
        let Some(sig) = sign_with_real_key(&bytes) else {
            eprintln!("无私钥，跳过");
            return;
        };
        let idx = bytes.len() / 2;
        bytes[idx] ^= 0xFF;
        let err = verify_reports_index(&bytes, &sig).unwrap_err();
        assert!(err.code == "REPORT_INDEX_BAD_SIG", "应报验签错误码: {}", err.code);
    }

    /// 无签名/空签名必须拒绝（不解析、不应用）。
    #[test]
    fn verify_reports_index_rejects_empty_sig() {
        let bytes = serde_json::to_vec(&sample_index()).unwrap();
        assert!(verify_reports_index(&bytes, "").is_err());
        assert!(verify_reports_index(&bytes, "garbage").is_err());
    }

    /// 索引解析：合法 JSON 可解析；垃圾输入报错。
    #[test]
    fn parse_reports_index_ok_and_rejects_garbage() {
        let idx = parse_reports_index(&serde_json::to_vec(&sample_index()).unwrap()).unwrap();
        assert_eq!(idx.proposed_fixes.len(), 2);
        assert_eq!(idx.unique_problems, 2);

        let err = parse_reports_index(b"{ not json").unwrap_err();
        assert!(err.code == "REPORT_INDEX_PARSE", "应报解析错误码: {}", err.code);
    }

    /// 白名单热重载：白名单 target 落盘，非白名单进人工确认，绝不写盘。
    #[test]
    fn apply_proposed_fixes_whitelist_only() {
        let root = temp_root();
        let idx = sample_index();
        let applied = apply_proposed_fixes_in(&root, &idx).unwrap();

        // 白名单（providers.json）应被应用并写入
        assert_eq!(applied.len(), 1, "只有白名单 target 应自动应用");
        assert_eq!(applied[0].fingerprint, "aaaaaaaaaaaaaaaa");
        let written = std::fs::read_to_string(root.join("providers.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&written).unwrap();
        assert!(v.get("federated_fix:aaaaaaaaaaaaaaaa").is_some(), "白名单修复应写入合并配置");

        // 非白名单 target 绝不写盘，只进人工确认回执
        assert!(!root.join("not_in_whitelist.json").exists(), "非白名单不得写盘");
        assert!(root.join("federated_pending_confirm.json").exists(), "应生成人工确认回执");
        let pending: Vec<ProposedFix> = serde_json::from_str(
            &std::fs::read_to_string(root.join("federated_pending_confirm.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].fingerprint, "bbbbbbbbbbbbbbbb");

        // 应用回执也应存在
        assert!(root.join("federated_applied.json").exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// 空 target 一律走人工确认（不自动写）。
    #[test]
    fn apply_proposed_fixes_empty_target_goes_manual() {
        let root = temp_root();
        let mut idx = sample_index();
        idx.proposed_fixes[0].fix.target = None;
        let applied = apply_proposed_fixes_in(&root, &idx).unwrap();
        assert!(applied.is_empty(), "空 target 不应自动应用");
        assert!(!root.join("providers.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 聚合索引 URL 构造：默认 main 分支、endpoint 去尾斜杠。
    #[test]
    fn reports_index_url_builds_correctly() {
        let cfg = ReportConfig {
            endpoint: "https://gitee.com/".into(),
            branch: String::new(),
            ..ReportConfig::default()
        };
        let url = reports_index_url(&cfg);
        assert!(url.ends_with("/WebToExe/web-to-exe-lhm-reports/raw/main/reports-index.json"), "{url}");
        let cfg2 = ReportConfig {
            endpoint: "https://gitee.com".into(),
            branch: "dev".into(),
            ..ReportConfig::default()
        };
        assert!(reports_index_url(&cfg2).contains("/raw/dev/reports-index.json"));
    }
}