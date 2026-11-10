//! V6.0 主脑架构 · IPC 命令层（后端驱动模式）
//!
//! 与 `crate::orchestrator`（纯核心逻辑，前端驱动 `orchestrator_step`）分工：
//!   核心 orchestrator.rs → JSON 动作解析 / g++ 编译 / 修复循环（无 AppHandle，可单测）
//!   本命令层             → 持有 AppHandle，登记任务并向后端驱动的主脑循环发射
//!                          `orchestrator://log` / `code_updated` / `done` 事件
//!
//! 事件通道契约（与前端 stores/taskStore.ts 严格对齐）：
//!   orchestrator://log          载荷 { taskId, role?, action?, message }
//!   orchestrator://code_updated 载荷 { taskId, content }
//!   orchestrator://done         载荷 { taskId, success, outputPath?, error? }
//!
//! 说明：V6.0 骨架阶段，`orchestrator_start` 负责登记任务并发射「主脑接管」起始
//! 日志，真正的 LLM 驱动循环（write_file / apply_patch / finish → 事件）由后续
//! 接入 `crate::orchestrator::run_loop` 完成；本命令保证前端骨架的事件通道可通。
use crate::error::AppError;
use crate::security;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, atomic::AtomicBool};
use tauri::{AppHandle, Emitter};

/// 活跃主脑任务注册表：task_id → 取消标志（与 builds / installs 同构）。
pub type TaskRegistry = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

/// 单条主脑日志载荷（orchestrator://log）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorLog {
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// 主脑动作：write_file / compile / start / dispatch 等
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub message: String,
}

/// 启动结果（前端确认任务已被接管）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorStartResult {
    pub task_id: String,
    pub accepted: bool,
}

/// 向前端发射一条主脑日志（幂等安全，失败不阻塞）。
pub fn emit_log(app: &AppHandle, log: OrchestratorLog) {
    let _ = app.emit("orchestrator://log", log);
}

/// 向前端推送代码更新（write_file / apply_patch 落盘后）。
/// 骨架预留：V6.0 主循环接入后由 run_loop 驱动调用。
#[allow(dead_code)]
pub fn emit_code_updated(app: &AppHandle, task_id: &str, content: &str) {
    let _ = app.emit(
        "orchestrator://code_updated",
        serde_json::json!({ "taskId": task_id, "content": content }),
    );
}

/// 向前端推送完成 / 报错。
/// 骨架预留：V6.0 主循环接入后由 run_loop 驱动调用。
#[allow(dead_code)]
pub fn emit_done(
    app: &AppHandle,
    task_id: &str,
    success: bool,
    output_path: Option<String>,
    error: Option<String>,
) {
    let _ = app.emit(
        "orchestrator://done",
        serde_json::json!({
            "taskId": task_id,
            "success": success,
            "outputPath": output_path,
            "error": error,
        }),
    );
}

/// 主脑任务注册表（AppState 注入）。
#[derive(Default)]
pub struct OrchestratorState {
    pub tasks: TaskRegistry,
}

impl OrchestratorState {
    pub fn new() -> Self {
        Self {
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

/// orchestrator_start(taskId, prompt, root) -> OrchestratorStartResult
///
/// V6.0 主脑入口：登记任务 → 发射「主脑接管」日志 → **spawn 后台任务驱动主脑协议循环**。
/// 项目根经越界防护校验（与全部项目命令同一套安全边界）。
///
/// 后台循环（`brain::brain_protocol_build`）：
///   1. 首轮调用主脑（BRAIN_PROTOCOL_SYSTEM + 需求）→ 返回 write_file / apply_patch / finish JSON；
///   2. write_file / apply_patch 落盘 → `gpp_build` 真实 g++ 全量编译；
///   3. 编译失败 → 清洗 stderr → 回传主脑 → 主脑 apply_patch 修复 → 重新编译；
///   4. 编译成功 → `orchestrator://done`（success=true, outputPath=exe）。
///
/// 每步经 `emit_log` 发射 `orchestrator://log`（action: write_file / compile / llm_call /
/// compile_ok / compile_fail / done），前端 taskStore 据此切换状态并展示 `[主脑动作]` 日志。
/// 取消经 `orchestrator_cancel` 置位取消标志，循环每轮轮询熔断。
#[tauri::command]
pub fn orchestrator_start(
    app: AppHandle,
    state: tauri::State<'_, OrchestratorState>,
    task_id: String,
    prompt: String,
    root: String,
) -> Result<OrchestratorStartResult, AppError> {
    // 越界防护：与全部项目命令同一套安全边界
    let root_path = security::validate_project_root(&root)?;

    // 登记任务（取消标志默认 false）
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut tasks = state
            .tasks
            .lock()
            .map_err(|_| AppError::internal())?;
        tasks.insert(task_id.clone(), cancel.clone());
    }

    // 主脑接管日志（首条，前端可见）
    emit_log(
        &app,
        OrchestratorLog {
            task_id: task_id.clone(),
            role: Some("主脑".to_string()),
            action: Some("start".to_string()),
            message: format!("👑 主脑接管任务：{}", truncate(&prompt, 80)),
        },
    );
    emit_log(
        &app,
        OrchestratorLog {
            task_id: task_id.clone(),
            role: Some("主脑".to_string()),
            action: Some("dispatch".to_string()),
            message: "🕸 已派发主脑调度循环：写码 → 编译 → 修复闭环".to_string(),
        },
    );

    // —— 后台驱动主脑协议循环（write_file / apply_patch / finish → 事件发射）——
    let app2 = app.clone();
    let task_id2 = task_id.clone();
    let prompt2 = prompt.clone();
    tauri::async_runtime::spawn(async move {
        // 每个动作回调 → 映射为 orchestrator://log（action 驱动前端 task.status）
        let mut on_event = |action: &str, path: String, message: String| {
            emit_log(
                &app2,
                OrchestratorLog {
                    task_id: task_id2.clone(),
                    role: Some("主脑".to_string()),
                    action: Some(action.to_string()),
                    message,
                },
            );
            let _ = path;
        };
        let max_turns = crate::orchestrator::DEFAULT_MAX_TURNS;
        match crate::brain::brain_protocol_build(
            &root_path,
            &prompt2,
            None,
            max_turns,
            Some(cancel),
            &mut on_event,
        )
        .await
        {
            Ok(outcome) => {
                let output_path = outcome.exe_path.as_ref().map(|p| p.display().to_string());
                emit_done(&app2, &task_id2, true, output_path, None);
            }
            Err(e) => {
                let err = format!(
                    "{}{}",
                    e.message,
                    e.detail
                        .as_ref()
                        .map(|d| format!("：{d}"))
                        .unwrap_or_default()
                );
                emit_done(&app2, &task_id2, false, None, Some(err));
            }
        }
    });

    Ok(OrchestratorStartResult {
        task_id,
        accepted: true,
    })
}

/// orchestrator_cancel(taskId) -> bool
///
/// 取消一个正在运行的主脑任务（置取消标志；后续主脑循环轮询该标志熔断）。
#[tauri::command]
pub fn orchestrator_cancel(
    state: tauri::State<'_, OrchestratorState>,
    task_id: String,
) -> Result<bool, AppError> {
    let tasks = state
        .tasks
        .lock()
        .map_err(|_| AppError::internal())?;
    if let Some(cancel) = tasks.get(&task_id) {
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// 截断长文本（日志友好展示）。
fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut t: String = s.chars().take(max).collect();
        t.push_str("…");
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_keeps_short() {
        assert_eq!(truncate("你好", 10), "你好");
    }

    #[test]
    fn truncate_clips_long() {
        let out = truncate("一二三四五六七八九十", 5);
        assert_eq!(out, "一二三四五…");
    }

    #[test]
    fn registry_insert_and_cancel() {
        let st = OrchestratorState::new();
        {
            let mut tasks = st.tasks.lock().unwrap();
            tasks.insert("t1".into(), Arc::new(AtomicBool::new(false)));
        }
        let tasks = st.tasks.lock().unwrap();
        let flag = tasks.get("t1").unwrap();
        assert!(!flag.load(std::sync::atomic::Ordering::SeqCst));
    }
}
