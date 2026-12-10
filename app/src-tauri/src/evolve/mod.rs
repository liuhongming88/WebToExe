//! evolve — L7 自举与进化隔离舱。
//!
//! 把「主脑改自己代码」收敛成一条不可绕过的安全链路：
//! `影子沙箱 clone → 沙箱内改 → 沙箱内变异编译/自测 → 出 patch.zip → 人类授权 → 启动器应用+崩溃回滚`。
//! 本模块只维护会话状态与沙箱写入/读取；编译门禁、补丁打包、应用与回滚分别在
//! `compile` / `manifest` / `apply` 子模块落地。
//!
//! 安全不变式（对齐 `security/redline`）：
//! - 所有进化写入只允许落在影子沙箱内（`escape_sandbox` 是不可饶恕红线）；
//! - 应用补丁写活 exe 前必须过 `security::gate` 人类一次性 Token（`self_evolve_apply`）。

pub mod agent;
pub mod apply;
pub mod build_chain;
pub mod compile;
pub mod manifest;
pub mod sandbox;

use crate::commands::patch;
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// 进化状态目录：`%APPDATA%/WebToExeLhm/evolve/`（session/transaction/result 落这里）。
pub fn state_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("evolve")
}

fn session_json_path() -> PathBuf {
    state_dir().join("session.json")
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub(crate) fn now_secs() -> u64 {
    (now_ms() / 1000) as u64
}

/// 一次自进化会话（持久化到 `session.json`，重启后仍可续读）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct EvolveSession {
    pub id: String,
    /// cloning | mutating | compiling | testing | packaging | awaiting_approval
    /// | applying | applied | failed_rolled_back | rejected | failed
    pub state: String,
    /// 本次进化的人类可读目标（用于审批文案）
    pub brief: String,
    pub session_dir: String,
    pub repo_dir: String,
    pub target_dir: String,
    pub patch_zip: Option<String>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    /// 沙箱内 SEARCH/REPLACE 轮数（看门狗上限防死循环）
    pub mutate_rounds: u32,
}

/// 进程内单活动会话（跨命令共享；持久化以 session.json 为准）。
static SESSION: Mutex<Option<EvolveSession>> = Mutex::new(None);

fn load_session() -> Option<EvolveSession> {
    let raw = std::fs::read_to_string(session_json_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_session(s: &EvolveSession) -> Result<(), AppError> {
    let dir = state_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::internal().with_detail(format!("创建进化状态目录失败：{e}")))?;
    let body = serde_json::to_string_pretty(s)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(session_json_path(), body)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))
}

pub(crate) fn current_session() -> Result<EvolveSession, AppError> {
    let g = SESSION
        .lock()
        .map_err(|_| AppError::new("EVOLVE_LOCK", "进化会话锁竞争，请重试"))?;
    g.clone()
        .or_else(load_session)
        .ok_or_else(|| AppError::new("EVOLVE_NO_SESSION", "当前没有进行中的自进化会话"))
}

pub(crate) fn update_session(mut s: EvolveSession) -> Result<EvolveSession, AppError> {
    s.updated_at = now_secs();
    save_session(&s)?;
    if let Ok(mut g) = SESSION.lock() {
        *g = Some(s.clone());
    }
    Ok(s)
}

/// 自动回路每成功落一次补丁就 +1（持久化到 session.json，看门狗跨命令生效）。
pub(crate) fn bump_mutate_round() -> Result<u32, AppError> {
    let mut s = current_session()?;
    s.mutate_rounds = s.mutate_rounds.saturating_add(1);
    update_session(s.clone())?;
    Ok(s.mutate_rounds)
}

/// 按编译阶段推进会话状态（check→compiling / test→testing / build→packaging）。
pub(crate) fn note_state(stage: String) -> Result<(), AppError> {
    let s = current_session()?;
    let state = match stage.as_str() {
        "check" => "compiling",
        "test" => "testing",
        "frontend-build" | "build" => "packaging",
        _ => return Ok(()),
    };
    let mut ns = s;
    ns.state = state.to_string();
    let _ = update_session(ns)?;
    Ok(())
}

/// 读当前会话（无会话返回 None，不报错）。读之前先做一次幽灵会话自愈。
#[tauri::command]
pub fn evolve_status() -> Option<EvolveSession> {
    let _ = heal_stale_session();
    if let Ok(g) = SESSION.lock() {
        if let Some(s) = g.as_ref() {
            return Some(s.clone());
        }
    }
    load_session()
}

/// 影子沙箱是否还在（会话目录 + repo 目录都存在才算）。
fn sandbox_alive(s: &EvolveSession) -> bool {
    PathBuf::from(&s.session_dir).is_dir() && PathBuf::from(&s.repo_dir).is_dir()
}

/// 判断会话是否「幽灵」（活跃态但影子沙箱已丢失）。纯判定、不碰盘，便于单测。
///
/// - 终态（applied/rejected/failed 等）不用管；
/// - `awaiting_approval` / `applying` 必须保留：补丁已落在 `evolve/` 下，应用不依赖沙箱；
/// - 其余活跃态（cloning/mutating/compiling/testing/packaging）沙箱不在即作废。
fn stale_session_reason(s: &EvolveSession) -> Option<&'static str> {
    let active = matches!(
        s.state.as_str(),
        "cloning" | "mutating" | "compiling" | "testing" | "packaging"
    );
    if !active {
        return None;
    }
    if sandbox_alive(s) {
        return None;
    }
    Some("影子沙箱已丢失（可能被磁盘清理或上次异常退出），本轮会话已自动作废，可重新开启进化")
}

/// 自愈「幽灵会话」：上次进程异常退出 / 用户手工清理磁盘后，session.json 仍停在
/// cloning/mutating/compiling/testing/packaging，但影子沙箱已不存在。
/// 不修的话自动回路会一直报「影子沙箱不存在」，且这个非终态会话会挡住新一轮进化。
/// 只把状态标 failed 并写清原因，**绝不删除任何目录**（磁盘清理留给用户）。
pub fn heal_stale_session() -> Option<EvolveSession> {
    let mut s = load_session()?;
    let reason = stale_session_reason(&s)?;
    s.state = "failed".into();
    s.error = Some(reason.into());
    s.updated_at = now_secs();
    let _ = save_session(&s);
    if let Ok(mut g) = SESSION.lock() {
        *g = Some(s.clone());
    }
    Some(s)
}

/// 自动回路最近一次收尾报告落盘（启动自检据此判断「上次是否失败、要不要续跑」）。
fn last_auto_path() -> PathBuf {
    state_dir().join("last_auto.json")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LastAutoReport {
    pub session_id: String,
    pub brief: String,
    pub ok: bool,
    pub steps: u32,
    pub edits: u32,
    pub summary: String,
    pub last_error: Option<String>,
    pub patch_zip: Option<String>,
    pub state: String,
    pub finished_at: u64,
}

/// 记录自动回路收尾报告（GUI / CLI 共用；文件缺失或损坏时前端按 null 处理）。
pub fn record_last_auto(rep: &agent::AutoReport) {
    let mut out = LastAutoReport {
        session_id: rep.session_id.clone(),
        brief: String::new(),
        ok: rep.ok,
        steps: rep.steps,
        edits: rep.edits,
        summary: rep.summary.clone(),
        last_error: rep.last_error.clone(),
        patch_zip: rep.patch_zip.clone(),
        state: rep.state.clone(),
        finished_at: now_secs(),
    };
    if let Ok(s) = current_session() {
        out.brief = s.brief;
    }
    if let Ok(body) = serde_json::to_string_pretty(&out) {
        let _ = std::fs::create_dir_all(state_dir());
        let _ = std::fs::write(last_auto_path(), body);
    }
}

/// 读最近一次自动回路收尾报告（无记录返回 None，不报错）。
#[tauri::command]
pub fn evolve_last_auto() -> Option<LastAutoReport> {
    let raw = std::fs::read_to_string(last_auto_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 自进化预检：一次问清「现在能不能开始进化」，避免用户点了自动进化才看到失败。
/// 只读探测，不 clone、不改盘。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolvePreflight {
    /// 活仓库根（None = 未绑定源码 / 无源码可上溯）
    pub source_root: Option<String>,
    pub git_ok: bool,
    pub cargo_ok: bool,
    pub node_ok: bool,
    /// 自愈后的当前会话状态（None = 无会话）
    pub session_state: Option<String>,
    pub session_brief: Option<String>,
    /// 是否可在沙箱里继续/开启一轮自动进化
    pub can_auto_run: bool,
    /// 人类可读的阻塞项（空数组 = 就绪）
    pub blockers: Vec<String>,
}

/// 跑一个 `--version` 探测（Windows 下 CREATE_NO_WINDOW，避免黑框闪一下）。
fn probe_bin(cmd: &str) -> bool {
    let mut c = std::process::Command::new(cmd);
    c.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c.output().map(|o| o.status.success()).unwrap_or(false)
}

/// 沙箱编译用的 cargo 探测：cargo 不在 PATH 时看 ~/.cargo/bin/cargo.exe 等常见安装位。
fn probe_cargo() -> bool {
    if probe_bin("cargo") {
        return true;
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(home) = std::env::var("USERPROFILE") {
        cands.push(PathBuf::from(&home).join(".cargo/bin/cargo.exe"));
    }
    if let Ok(home) = std::env::var("CARGO_HOME") {
        cands.push(PathBuf::from(home).join("bin/cargo.exe"));
    }
    cands.into_iter().any(|p| p.is_file())
}

#[tauri::command]
pub fn evolve_preflight() -> EvolvePreflight {
    let _ = heal_stale_session();
    let source = sandbox::live_repo_root();
    let git_ok = {
        let mut c = std::process::Command::new(sandbox::git_bin());
        c.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        c.output().map(|o| o.status.success()).unwrap_or(false)
    };
    let cargo_ok = probe_cargo();
    let node_ok = probe_bin("node");

    let mut blockers: Vec<String> = Vec::new();
    if source.is_none() {
        blockers.push(
            "未找到平台源码仓库：请到 设置页 → 开发者自举模式 绑定源码目录（通常指向 .../app）".into(),
        );
    }
    if !git_ok {
        blockers.push("未找到 git（影子沙箱需要 git clone 活仓库）".into());
    }
    if !cargo_ok {
        blockers.push("未找到 cargo（沙箱编译门禁需要 Rust 工具链）".into());
    }
    if !node_ok {
        blockers.push("未找到 node（出包阶段需要前端构建）".into());
    }

    let session = crate::evolve::current_session().ok();
    if let Some(s) = &session {
        if matches!(s.state.as_str(), "awaiting_approval" | "applying") {
            blockers.push(format!(
                "上一轮补丁待人类授权或正在应用（{}），请先处理",
                s.state
            ));
        }
        // 沙箱丢失的幽灵会话已在 heal 里作废；这里只剩真正活跃的会话可续跑。
    }

    EvolvePreflight {
        source_root: source.map(|p| p.to_string_lossy().to_string()),
        git_ok,
        cargo_ok,
        node_ok,
        session_state: session.as_ref().map(|s| s.state.clone()),
        session_brief: session.as_ref().map(|s| s.brief.clone()),
        can_auto_run: blockers.is_empty(),
        blockers,
    }
}

/// 开启一次自进化：`git clone` 活仓库到影子沙箱，进入 `mutating` 状态。
#[tauri::command]
pub fn evolve_start(brief: String) -> Result<EvolveSession, AppError> {
    // 沙箱已丢失的幽灵会话先作废，否则新会话会被 EVOLVE_BUSY 挡住。
    let _ = heal_stale_session();
    {
        let g = SESSION
            .lock()
            .map_err(|_| AppError::new("EVOLVE_LOCK", "进化会话锁竞争，请重试"))?;
        if let Some(s) = g.as_ref() {
            let terminal = matches!(
                s.state.as_str(),
                "applied" | "failed_rolled_back" | "rejected" | "failed"
            );
            if !terminal {
                return Err(AppError::new(
                    "EVOLVE_BUSY",
                    format!("已有一次自进化进行中（状态：{}），请先完成或放弃", s.state),
                ));
            }
        }
    }

    let id = format!("{}{}", sandbox::SESSION_PREFIX, now_ms());
    let dir = sandbox::session_dir(&id);
    let repo = sandbox::repo_dir(&dir);
    let target = sandbox::target_dir(&dir);
    let mut session = EvolveSession {
        id,
        state: "cloning".into(),
        brief: brief.trim().to_string(),
        session_dir: dir.to_string_lossy().to_string(),
        repo_dir: repo.to_string_lossy().to_string(),
        target_dir: target.to_string_lossy().to_string(),
        created_at: now_secs(),
        updated_at: now_secs(),
        mutate_rounds: 0,
        ..Default::default()
    };

    match sandbox::git_clone(&dir) {
        Ok(_) => {
            session.state = "mutating".into();
            update_session(session)
        }
        Err(e) => {
            session.state = "failed".into();
            session.error = Some(e.message.clone());
            let _ = save_session(&session);
            if let Ok(mut g) = SESSION.lock() {
                *g = Some(session);
            }
            Err(e)
        }
    }
}

/// 沙箱内外科手术补丁（复用 patch.rs 三档匹配）。所有写入收口到影子沙箱。
#[tauri::command]
pub fn evolve_apply_patch(
    path: String,
    patch_text: String,
) -> Result<patch::ApplyPatchResult, AppError> {
    let s = current_session()?;
    // L7 看门狗：沙箱变异轮数封顶，防止主脑在「改→错→改」里死循环烧配额。
    if s.mutate_rounds >= compile::MAX_MUTATE_ROUNDS {
        return Err(AppError::new(
            "EVOLVE_ROUND_LIMIT",
            format!(
                "影子沙箱变异已达上限（{} 轮），自动改码已停止。请人工检查沙箱，或放弃本次进化后重开。",
                compile::MAX_MUTATE_ROUNDS
            ),
        ));
    }
    let repo = PathBuf::from(&s.repo_dir);
    let target = sandbox::resolve_inside(&repo, &path)?;
    sandbox::guard_no_symlink_escape(&repo, &target)?;
    if !target.is_file() {
        return Err(AppError::new(
            "EVOLVE_FILE_MISSING",
            format!("影子沙箱内目标文件不存在：{path}"),
        ));
    }
    let original = std::fs::read_to_string(&target)
        .map_err(|e| AppError::internal().with_detail(format!("读取沙箱文件失败：{e}")))?;
    let blocks = patch::parse_blocks(&patch_text);
    let result = patch::apply_blocks(&original, &blocks);
    if result.ok && result.applied > 0 {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        std::fs::write(&target, &result.new_code)
            .map_err(|e| AppError::internal().with_detail(format!("写入沙箱文件失败：{e}")))?;
        let mut ns = s.clone();
        ns.mutate_rounds += 1;
        let _ = update_session(ns);
    }
    Ok(result)
}

/// 读影子沙箱内文件给主脑（单文件上限 256 KB，超大/非 UTF-8 跳过）。
#[tauri::command]
pub fn evolve_read_file(paths: Vec<String>) -> Result<Vec<crate::bootstrap::SourceFile>, AppError> {
    let s = current_session()?;
    let repo = PathBuf::from(&s.repo_dir);
    let mut out = Vec::new();
    for rel in paths {
        let target = sandbox::resolve_inside(&repo, &rel)?;
        if !target.is_file() {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&target) else {
            continue;
        };
        if meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&target) else {
            continue;
        };
        out.push(crate::bootstrap::SourceFile { path: rel, content });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_session(state: &str, alive: bool, tag: &str) -> EvolveSession {
        let base = std::env::temp_dir().join(format!(
            "wte-evolve-heal-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        if alive {
            std::fs::create_dir_all(base.join("repo")).unwrap();
        }
        EvolveSession {
            id: format!("session-test-{tag}"),
            state: state.into(),
            brief: "测试".into(),
            session_dir: base.to_string_lossy().to_string(),
            repo_dir: base.join("repo").to_string_lossy().to_string(),
            target_dir: base.join("target").to_string_lossy().to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn stale_active_session_without_sandbox_is_healed() {
        for state in ["cloning", "mutating", "compiling", "testing", "packaging"] {
            let s = mk_session(state, false, state);
            assert!(
                stale_session_reason(&s).is_some(),
                "{state} 且沙箱丢失应判为幽灵会话"
            );
        }
    }

    #[test]
    fn active_session_with_sandbox_is_kept() {
        let s = mk_session("testing", true, "alive");
        assert!(stale_session_reason(&s).is_none(), "沙箱还在，不能作废");
        let _ = std::fs::remove_dir_all(&s.session_dir);
    }

    #[test]
    fn awaiting_approval_survives_missing_sandbox() {
        // 补丁已出，应用不依赖沙箱：绝不能把待授权会话自愈掉，否则用户错过审批入口。
        let s = mk_session("awaiting_approval", false, "approval");
        assert!(stale_session_reason(&s).is_none());
        let s2 = mk_session("applied", false, "applied");
        assert!(stale_session_reason(&s2).is_none());
    }
}
