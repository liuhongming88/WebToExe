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

/// 读当前会话（无会话返回 None，不报错）。
#[tauri::command]
pub fn evolve_status() -> Option<EvolveSession> {
    if let Ok(g) = SESSION.lock() {
        if let Some(s) = g.as_ref() {
            return Some(s.clone());
        }
    }
    load_session()
}

/// 开启一次自进化：`git clone` 活仓库到影子沙箱，进入 `mutating` 状态。
#[tauri::command]
pub fn evolve_start(brief: String) -> Result<EvolveSession, AppError> {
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
