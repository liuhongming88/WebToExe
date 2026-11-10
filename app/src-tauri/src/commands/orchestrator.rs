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
use std::path::{Path, PathBuf};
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
/// `path` 为相对工程根的文件路径（前端用它标记「文件已更新」来源）。
pub fn emit_code_updated(app: &AppHandle, task_id: &str, content: &str, path: &str) {
    let _ = app.emit(
        "orchestrator://code_updated",
        serde_json::json!({ "taskId": task_id, "content": content, "path": path }),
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

/// execute_agent_action(root, actionJson) -> AgentActionResult
///
/// 主脑协议执行引擎的 IPC 入口：解析主脑传来的 JSON 动作并**执行**，返回结构化结果。
///   - write_file  → 落盘；
///   - apply_patch → 模糊匹配（去除全部空白后唯一命中才替换），否则 NOT_FOUND/AMBIGUOUS 错误详情；
///   - compile     → g++ 全量编译，失败时提取 file:line:col 错误详情回传主脑；
///   - finish      → 结束。
///
/// 动作本身失败（补丁未命中 / 编译失败）**不抛错**，而是返回 `ok:false + error` 结构化详情，
/// 由主脑/前端据此决定下一步；仅当 JSON 彻底无法解析才返回 Err（AI_PROTOCOL_ERROR）。
///
/// 核心逻辑在 `crate::orchestrator::execute_agent_action`（纯函数，可单测，无 AppHandle 依赖）。
#[tauri::command]
pub fn execute_agent_action(
    root: String,
    action_json: String,
) -> Result<crate::orchestrator::AgentActionResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    crate::orchestrator::execute_agent_action(&root_path, &action_json).map_err(AppError::from)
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

    // —— per-task 工作目录隔离（场景③多 Tab 防串味）——
    // 每个任务独立 src/out/cwd，绝不与其它 Tab 共享；成功清理，失败/取消保留现场便于排查。
    // task_id 为 UUID（前端 crypto.randomUUID），可直接作目录名，无需再净化。
    let task_root = root_path.join(".wte-tasks").join(&task_id);
    std::fs::create_dir_all(&task_root)
        .map_err(|e| AppError::internal().with_detail(format!("创建任务目录失败：{e}")))?;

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
        // 每个动作回调 → 映射为 orchestrator://log（action 驱动前端 task.status）；
        // 特殊：code → 直接推 code_updated（Monaco 实时刷新 + 右侧绿点）；thought → 走 log（action=thought，前端打印 [主脑思考]）
        let mut on_event = |action: &str, path: String, message: String| {
            if action == "code" {
                emit_code_updated(&app2, &task_id2, &message, &path);
                return;
            }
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
        let result = crate::brain::brain_protocol_build(
            &task_root,
            &prompt2,
            None,
            max_turns,
            Some(cancel),
            &mut on_event,
        )
        .await;
        match result {
            Ok(outcome) => {
                // —— 产物持久化到 dist/（方案 A）——
                // 主脑产物原在 task_root/out/<name>.exe，成功分支直接 remove_dir_all(task_root)
                // 会把它删掉，而前端仅存 outputPath 字符串、产物面板只扫 <项目>/dist/，
                // 导致"编译成功但产物丢失/不可见/无法运行"。故先把 exe 复制到
                // <项目>/dist/<task_id前8位>_<name>.exe（产物面板可见 + 多 Tab 唯一前缀不覆盖），
                // **复制成功才清理 task_root**；复制失败不吞、保留任务目录现场便于排查。
                let output_path = match outcome.exe_path.as_ref() {
                    Some(exe) => {
                        let exe_name = exe
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or_default()
                            .to_string();
                        if exe_name.is_empty() {
                            // 拿不到文件名（理论不可达）：退回原始路径，保留现场
                            log::warn!("主脑产物无文件名，保留任务目录: {}", exe.display());
                            Some(exe.display().to_string())
                        } else {
                            match stage_artifact(&task_root, &root_path.join("dist"), &exe_name, &task_id2) {
                                Ok(dst) => {
                                    // 成功才删任务目录（产物已持久化到 dist/）
                                    let _ = std::fs::remove_dir_all(&task_root);
                                    Some(dst.display().to_string())
                                }
                                Err(e) => {
                                    // 复制失败：不吞错误、保留任务目录（磁盘满/权限等现场可查）
                                    log::warn!("产物移入 dist 失败，保留任务目录: {e}");
                                    Some(exe.display().to_string())
                                }
                            }
                        }
                    }
                    None => None,
                };
                emit_done(&app2, &task_id2, true, output_path, None);
            }
            Err(e) => {
                // 失败/取消：保留 task_root 现场（src/ 落盘内容 + out/ 产物 + 未完成的修复痕迹）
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

/// 把主脑产物从任务目录 stage 到 `<项目>/dist/<task_id前8位>_<exe_name>`（方案 A）。
///
/// 纯函数可单测。约定：
///   · `exe_name` 取自已产出的 exe_path.file_name()（命名规则在 `gpp_build`，勿重新拼）；
///   · tag 取 task_id 前 8 个字母数字字符（UUID 前 8 位是 hex，本安全；过滤防未来格式变）；
///   · dist 不存在则先 `create_dir_all`（新项目根没有 dist 目录，直接 copy 会报错）；
///   · 返回 dst 绝对路径；任何一步失败返回带上下文的 Err（**调用方据此决定是否保留现场**）。
fn stage_artifact(
    task_root: &Path,
    dist: &Path,
    exe_name: &str,
    task_id: &str,
) -> Result<PathBuf, String> {
    let src = task_root.join("out").join(exe_name);
    std::fs::create_dir_all(dist).map_err(|e| format!("建 dist 失败: {e}"))?;
    let tag: String = task_id
        .chars()
        .filter(|c| c.is_alphanumeric())
        .take(8)
        .collect();
    let dst = dist.join(format!("{tag}_{exe_name}"));
    std::fs::copy(&src, &dst).map_err(|e| format!("复制产物失败: {e}"))?;
    Ok(dst)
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

    // ---- 方案 A：stage_artifact 落 dist/ + task 前缀，多 Tab 不覆盖 + 产物面板可见 ----
    #[test]
    fn stage_artifact_copies_to_dist_with_prefix() {
        let base = std::env::temp_dir().join(format!("wte_stage_ok_{}", std::process::id()));
        let task_id = "01234567-89ab-cdef-0123-456789abcdef";
        let task_root = base.join(".wte-tasks").join(task_id);
        let dist = base.join("dist");
        std::fs::create_dir_all(task_root.join("out")).unwrap();
        std::fs::write(task_root.join("out").join("app.exe"), b"FAKE-EXE-BYTES").unwrap();

        let dst = stage_artifact(&task_root, &dist, "app.exe", task_id).unwrap();

        // 产物名 = <task_id 前 8 位 hex>_<exe_name>，落在 dist/（产物面板扫描目录）
        assert_eq!(dst.file_name().unwrap().to_str().unwrap(), "01234567_app.exe");
        assert!(dst.starts_with(&dist));
        // 内容一致（非仅存在）
        assert_eq!(std::fs::read(&dst).unwrap(), b"FAKE-EXE-BYTES");
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- src 不存在 → Err（保证失败分支不删 task_root 的测试兜底）----
    #[test]
    fn stage_artifact_missing_src_errors() {
        let base = std::env::temp_dir().join(format!("wte_stage_miss_{}", std::process::id()));
        let task_root = base.join(".wte-tasks").join("task-x");
        let dist = base.join("dist");
        // 未创建 out/，src 必然缺失
        let err = stage_artifact(&task_root, &dist, "app.exe", "task-x").unwrap_err();
        assert!(err.contains("复制产物失败"), "应报复制失败，得到：{err}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
