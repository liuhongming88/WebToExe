//! V6.0 主脑架构 · IPC 命令层（后端驱动模式）
//!
//! 与 `crate::orchestrator`（纯核心逻辑，无 AppHandle，可单测）分工：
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
use std::sync::{atomic::AtomicBool, Arc, Mutex};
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

/// V6.3 按需加载：向前端推送「插件已唤醒」事件。
///
/// 主脑本轮通过 `load_tool` / `[技能:xxx]` 引用了某插件并成功加载全文后发射，
/// 前端聊天界面旁的呼吸灯据此点亮，显示"当前已唤醒的插件"。
/// 负载：`{ taskId, pluginId, name? }`——name 缺失时前端回退显示 pluginId。
pub fn emit_plugin_wake(app: &AppHandle, task_id: &str, plugin_id: &str, name: Option<&str>) {
    let _ = app.emit(
        "plugin://wake",
        serde_json::json!({
            "taskId": task_id,
            "pluginId": plugin_id,
            "name": name,
        }),
    );
}

/// V6.3 主脑自主吞噬（Auto-Scavenge）移交：向前端推送「请确认自动安装」事件。
///
/// 主脑本轮通过 `auto_install_exe` 引用某关键字后，由 brain.rs 拦截发射；
/// 前端收到后调 `auto_install_exe(keyword)` IPC（搜索→封装/挂起），多候选时弹窗，
/// 用户点选后调 `confirm_auto_install(exe_path)` 恢复封装。
/// 负载：`{ taskId, keyword }`。
pub fn emit_auto_install(app: &AppHandle, task_id: &str, keyword: &str) {
    let _ = app.emit(
        "plugin://auto-install",
        serde_json::json!({ "taskId": task_id, "keyword": keyword }),
    );
}

/// V6.8 主脑中途提问（ask_user）：向前端推送「泛化澄清面板」载荷。
///
/// 主脑本轮输出 `ask_user`（推理中途发现真实歧义）→ brain.rs 拦截并挂起等待 →
/// 本事件把 `{ id, question, options }` 交给前端渲染成选项卡片；用户选定后调
/// `resolve_ask_user(id, choice)` IPC 回传，挂起的主脑循环即恢复。
/// 负载：`{ taskId, id, question, options }`（taskId 供前端按 Tab 定位弹窗）。
pub fn emit_ask_user(app: &AppHandle, task_id: &str, payload: &serde_json::Value) {
    let enriched = serde_json::json!({
        "taskId": task_id,
        "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or_default(),
        "question": payload.get("question").and_then(|v| v.as_str()).unwrap_or_default(),
        "options": payload.get("options").cloned().unwrap_or_else(|| serde_json::json!([])),
    });
    let _ = app.emit("orchestrator://ask_user", enriched);
}

/// V9.1 任务清单（update_plan）：向前端推送 todo 面板载荷。
///
/// 主脑本轮输出 `update_plan` 后，brain.rs 归一化（恰好一个 in_progress）→ 本事件把
/// `{ taskId, steps:[{title,status}] }` 交给前端渲染成 todo 清单；status ∈ pending/in_progress/done。
pub fn emit_plan_todo(app: &AppHandle, task_id: &str, payload: &serde_json::Value) {
    let steps = payload.as_array().cloned().unwrap_or_default();
    let _ = app.emit(
        "orchestrator://plan_todo",
        serde_json::json!({ "taskId": task_id, "steps": steps }),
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
        let mut tasks = state.tasks.lock().map_err(|_| AppError::internal())?;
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
        // V6.3：plugin_wake → 直接推 plugin://wake（前端呼吸灯点亮当前已唤醒插件）
        let mut on_event = |action: &str, path: String, message: String| {
            if action == "code" {
                emit_code_updated(&app2, &task_id2, &message, &path);
                return;
            }
            if action == "plugin_wake" {
                // message = 插件 id（name 由前端从 pluginStore 反查）
                emit_plugin_wake(&app2, &task_id2, &message, None);
                return;
            }
            if action == "plugin_auto_install" {
                // V6.3 主脑自主吞噬移交：message = 搜索关键字，前端接管搜索→弹窗→确认封装
                emit_auto_install(&app2, &task_id2, &message);
                return;
            }
            if action == "ask" {
                // V6.8 主脑中途提问：message = ask_user 载荷 JSON（id/question/options），
                // 前端泛化澄清面板渲染选项；用户选定后 resolve_ask_user 回传，主脑循环恢复。
                if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&message) {
                    emit_ask_user(&app2, &task_id2, &payload);
                } else {
                    log::warn!("ask_user 载荷解析失败，已忽略：{message}");
                }
                return;
            }
            if action == "plan_todo" {
                // V9.1 任务清单：message = steps JSON 数组（[{title,status}]），前端渲染 todo 面板。
                if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&message) {
                    emit_plan_todo(&app2, &task_id2, &payload);
                } else {
                    log::warn!("plan_todo 载荷解析失败，已忽略：{message}");
                }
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
        // L6 P0：`budget.json` 关闭时原样用旧常量（8）；打开后按预算推导（默认 40）
        let kcfg = crate::kernel::config::load();
        let max_turns =
            crate::kernel::config::resolve_max_turns(kcfg, crate::orchestrator::DEFAULT_MAX_TURNS);
        let result = crate::brain::brain_protocol_build(
            &task_root,
            &prompt2,
            None,
            max_turns,
            Some(cancel),
            None, // selected_skills：当前未按技能限定清单范围（None = 全量，向后兼容）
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
                            match stage_artifact(&task_root, &root_path.join("dist"), &exe_name) {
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
    let tasks = state.tasks.lock().map_err(|_| AppError::internal())?;
    if let Some(cancel) = tasks.get(&task_id) {
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// resolve_ask_user(id, choice) -> { ok }
///
/// V6.8 主脑中途提问的回传入口：用户在泛化澄清面板选定某选项后，前端把该选项的
/// `phrase`（等价于用户亲口说的话）通过本命令送回，唤醒挂起的主脑循环并注入下一轮输入。
/// `ok=false` 表示无匹配的挂起请求（已取消 / 已恢复 / 重复回传），前端应静默忽略。
#[tauri::command]
pub fn resolve_ask_user(id: String, choice: String) -> serde_json::Value {
    let ok = crate::orchestrator::resolve_ask(&id, &choice);
    if !ok {
        log::debug!("resolve_ask_user 无匹配的挂起 ask（已取消/已恢复/重复）：{id}");
    }
    serde_json::json!({ "ok": ok })
}

/// 把主脑产物从任务目录 stage 到 `<项目>/dist/<exe_name>`（方案 A）。
///
/// 纯函数可单测。约定：
///   · `exe_name` 取自已产出的 exe_path.file_name()（命名规则在 `gpp_build`：已是
///     **中文需求名**如「数字看板.exe」，勿重新拼、勿加前缀）；
///   · 目标名直接用 `exe_name`（产物列表要显示用户要求的中文名，不带 `<task前8位>_`
///     英文前缀）；同项目重复构建同名产物时追加 `_2`/`_3` 序号防覆盖；
///   · dist 不存在则先 `create_dir_all`（新项目根没有 dist 目录，直接 copy 会报错）；
///   · 返回 dst 绝对路径；任何一步失败返回带上下文的 Err（**调用方据此决定是否保留现场**）。
fn stage_artifact(task_root: &Path, dist: &Path, exe_name: &str) -> Result<PathBuf, String> {
    let src = task_root.join("out").join(exe_name);
    std::fs::create_dir_all(dist).map_err(|e| format!("建 dist 失败: {e}"))?;
    // 主脑每次构建同名需求都落到 dist/<exe_name>：先清理历史累积的 `name`/`name_2`/`name_3`…
    // 旧副本，再覆盖写当前产物，与 Cpp17Builder「先删旧产物再产出」的语义一致，
    // 否则产物列表（按修改时间倒序扫 dist）会越积越多、且 run/delete_artifact 只认主名。
    for legacy in stale_artifacts(dist, exe_name) {
        let _ = std::fs::remove_file(&legacy);
    }
    let dst = dist.join(exe_name);
    std::fs::copy(&src, &dst).map_err(|e| format!("复制产物失败: {e}"))?;
    Ok(dst)
}

/// 同 exe_name 的历史副本：`<exe_name>` 本身 + `_2`/`_3`… 序列（仅扫当前命名，不清无关文件）。
fn stale_artifacts(dist: &Path, exe_name: &str) -> Vec<PathBuf> {
    let path = std::path::Path::new(exe_name);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| exe_name.to_string());
    let ext = path
        .extension()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut out = vec![dist.join(exe_name)];
    for n in 2..=20 {
        let cand = if ext.is_empty() {
            dist.join(format!("{stem}_{n}"))
        } else {
            dist.join(format!("{stem}_{n}.{ext}"))
        };
        if cand.exists() {
            out.push(cand);
        }
    }
    out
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
            let mut tasks = st.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks.insert("t1".into(), Arc::new(AtomicBool::new(false)));
        }
        let tasks = st.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let flag = tasks.get("t1").unwrap();
        assert!(!flag.load(std::sync::atomic::Ordering::SeqCst));
    }

    // ---- 方案 A：stage_artifact 落 dist/ 且产物名=中文需求名（不带英文前缀）----
    #[test]
    fn stage_artifact_copies_to_dist_with_product_name() {
        let base = std::env::temp_dir().join(format!("wte_stage_ok_{}", std::process::id()));
        let task_root = base
            .join(".wte-tasks")
            .join("01234567-89ab-cdef-0123-456789abcdef");
        let dist = base.join("dist");
        std::fs::create_dir_all(task_root.join("out")).unwrap();
        // 主脑 gpp_build 产出的 exe 名已是中文需求名（数字看板.exe），stage 不再拼前缀
        std::fs::write(
            task_root.join("out").join("数字看板.exe"),
            b"FAKE-EXE-BYTES",
        )
        .unwrap();

        let dst = stage_artifact(&task_root, &dist, "数字看板.exe").unwrap();

        // 产物名 = 中文需求名，落在 dist/（产物面板扫描目录）
        assert_eq!(dst.file_name().unwrap().to_str().unwrap(), "数字看板.exe");
        assert!(dst.starts_with(&dist));
        // 内容一致（非仅存在）
        assert_eq!(std::fs::read(&dst).unwrap(), b"FAKE-EXE-BYTES");
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- 同名重复构建 → 覆盖同名 + 清理历史 _2 副本（与 Cpp17Builder 语义一致，不再累积）----
    #[test]
    fn stage_artifact_repeat_overwrites_and_prunes_stale() {
        let base = std::env::temp_dir().join(format!("wte_stage_coll_{}", std::process::id()));
        let task_root = base
            .join(".wte-tasks")
            .join("01234567-89ab-cdef-0123-456789abcdef");
        let dist = base.join("dist");
        std::fs::create_dir_all(task_root.join("out")).unwrap();
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(
            task_root.join("out").join("数字看板.exe"),
            b"FAKE-EXE-BYTES",
        )
        .unwrap();
        // 预置一份历史累积的 _2 副本（旧行为残留）
        std::fs::write(dist.join("数字看板_2.exe"), b"OLD-LEGACY").unwrap();

        let first = stage_artifact(&task_root, &dist, "数字看板.exe").unwrap();
        assert_eq!(first.file_name().unwrap().to_str().unwrap(), "数字看板.exe");
        // 第二次同名构建 → 仍是主名（不产生 _2），且历史 _2 副本被清理
        let second = stage_artifact(&task_root, &dist, "数字看板.exe").unwrap();
        assert_eq!(
            second.file_name().unwrap().to_str().unwrap(),
            "数字看板.exe"
        );
        assert!(
            !dist.join("数字看板_2.exe").exists(),
            "历史 _2 副本应被清理"
        );
        assert_eq!(std::fs::read(&second).unwrap(), b"FAKE-EXE-BYTES");
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- src 不存在 → Err（保证失败分支不删 task_root 的测试兜底）----
    #[test]
    fn stage_artifact_missing_src_errors() {
        let base = std::env::temp_dir().join(format!("wte_stage_miss_{}", std::process::id()));
        let task_root = base.join(".wte-tasks").join("task-x");
        let dist = base.join("dist");
        // 未创建 out/，src 必然缺失
        let err = stage_artifact(&task_root, &dist, "app.exe").unwrap_err();
        assert!(err.contains("复制产物失败"), "应报复制失败，得到：{err}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
