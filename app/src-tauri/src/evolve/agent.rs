//! evolve/agent.rs — L7 自动进化回路（感知 → 推理 → 动作 → 观察 → 自纠错）。
//!
//! 平台自研全自动 agent 骨架：不再要求模型一次性输出整份修复，而是给它一个
//! **受限动作空间**（list / read / edit / check / finish），每一步都回灌真实结果：
//! - 感知：仓库结构 + 当前改动 + 上一动作结果（含 cargo check 报错尾部）；
//! - 动作：模型只输出一个 JSON 对象；
//! - 观察：list/read 返回真实文件内容，edit 后自动跑 `cargo check`，失败尾巴进入下一步；
//! - 自纠错：check 未通过时拒绝 finish，模型必须读完报错继续改；
//! - 双封顶：单次步数上限 + 会话变异轮数上限（`compile::MAX_MUTATE_ROUNDS`）。
//!
//! 安全不变式与父模块一致：所有写盘都过 `sandbox::resolve_inside` + `guard_no_symlink_escape`，
//! 模型无法执行任意命令，也无法越出 `%APPDATA%/WebToExeLhm/evolve_sandbox/`。

use crate::commands::patch;
use crate::error::AppError;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Emitter;

/// 单次自动回路默认步数（一次模型调用算一步；edit 后的自动 check 不额外计步）。
/// 十万行库需要 10~20 步定位，再 2~6 步改码；预算紧 → 模型会探索完步数耗尽。
pub const DEFAULT_MAX_STEPS: u32 = 24;
/// 连续编译失败上限：超过即强制停止自动修复，要求模型如实汇报（防烧配额死循环）。
const MAX_CONSECUTIVE_CHECK_FAILS: u32 = 3;
/// 回灌给模型的上下文字符上限（仓库树 + 历史 + 观察各自再截断）。
const MAX_CONTEXT_CHARS: usize = 14_000;
/// 单文件读取上限（超出部分截断，避免撑爆上下文）。
const MAX_FILE_CHARS: usize = 48_000;
/// 历史条目保留上限。
const MAX_HISTORY_ENTRIES: usize = 12;
/// 连续无法解析动作的次数上限（超过即中止，防止模型复读废话烧配额）。
const MAX_CONSECUTIVE_PARSE_FAILURES: u32 = 3;
/// 仓库树最多列出多少条。
const MAX_TREE_ENTRIES: usize = 320;
/// 单次只能有一轮自动回路在跑（跨命令并发保护）。
static AUTO_RUNNING: AtomicBool = AtomicBool::new(false);

const AGENT_SYSTEM: &str = r#"你是 WebToExeLhm 平台（Tauri 2 + Vue 3 + Rust + TypeScript）的自进化工程师，运行在影子沙箱里。
你每一步只输出一个 JSON 对象，不要解释、不要 Markdown 代码块，从下面 5 个动作里选一个：
{"action":"list","path":"app/src"}
{"action":"read","path":"app/src/stores/agent.ts"}
{"action":"edit","path":"app/src/x.ts","search":"待替换的原文片段","replace":"替换后的新代码"}
{"action":"check"}
{"action":"finish","summary":"一句话说明改了什么"}

铁律：
1. 路径一律相对 git 仓库根（示例 app/src-tauri/src/brain.rs），禁止绝对路径与 ..
2. 只能修改已存在的文件；edit 的 search 必须是文件里真实存在的一段原文，建议 5~20 行并包含足够上下文保证唯一
3. 改动尽量小、贴合现有风格；不要碰 secrets、证书、构建产物
4. 每次 edit 后系统会自动跑 cargo check，请根据真实报错继续定位，不要盲改
5. 只有 check 通过后才能 finish；没通过就继续读报错涉及的源码再改
6. 一次只解决一个编译问题，优先最小可行改动
7. 优先 read【代码索引预筛 · 相关文件】里列出的文件再决定 edit；只有它们都不相关时才 list 探索"#;

/// 模型可执行的动作（受限动作空间，不含任意 shell）。
#[derive(Debug, Clone, PartialEq)]
pub enum AgentAction {
    List { path: String },
    Read { path: String },
    Edit {
        path: String,
        search: String,
        replace: String,
    },
    Check,
    Finish { summary: String },
}

/// 一次自动回路的收尾报告（前端展示「改了几处 / 是否通过 / 补丁包在哪」）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoReport {
    pub session_id: String,
    /// 沙箱编译是否通过（含 auto_finish 后的测试/出包结果）。
    pub ok: bool,
    pub steps: u32,
    pub edits: u32,
    pub last_check_ok: bool,
    pub summary: String,
    pub last_error: Option<String>,
    pub patch_zip: Option<String>,
    pub state: String,
}

/// 自动回路入口：没有可用会话时按 brief 新开一个（git clone 影子沙箱），然后跑循环。
/// `auto_finish=true` 时在编译通过后继续跑 `cargo test --lib` → 前端构建 + release 构建 + 签名出包。
#[tauri::command]
pub async fn evolve_auto_run(
    app: tauri::AppHandle,
    brief: Option<String>,
    max_steps: Option<u32>,
    auto_finish: Option<bool>,
) -> Result<AutoReport, AppError> {
    let rep = run_core(
        Some(&app),
        brief,
        max_steps,
        auto_finish,
        crate::evolve::sandbox::SandboxTier::Workspace,
    )
    .await?;
    crate::evolve::record_last_auto(&rep);
    Ok(rep)
}

/// CLI/headless 入口：无 AppHandle 跑一轮自动进化（不 emit UI 日志，auto_finish 走无流测试）。
/// 供 `wte-evolve-cli` bin 与自动化测试复用；出包（签名私钥）仍只属 GUI 路径。
/// `tier` 控制沙箱权限档位（默认工作区），CLI `--tier` 解析见 [`crate::evolve::sandbox::parse_tier`]。
pub async fn cli_run(
    brief: Option<String>,
    max_steps: Option<u32>,
    auto_finish: Option<bool>,
    tier: crate::evolve::sandbox::SandboxTier,
) -> Result<AutoReport, AppError> {
    let rep = run_core(None, brief, max_steps, auto_finish, tier).await?;
    crate::evolve::record_last_auto(&rep);
    Ok(rep)
}

/// 公共核心：`Some(app)` = GUI（emit + test + 出包）；`None` = CLI/测试（nosstream test）。
async fn run_core(
    app: Option<&tauri::AppHandle>,
    brief: Option<String>,
    max_steps: Option<u32>,
    auto_finish: Option<bool>,
    tier: crate::evolve::sandbox::SandboxTier,
) -> Result<AutoReport, AppError> {
    if AUTO_RUNNING.swap(true, Ordering::SeqCst) {
        return Err(AppError::new(
            "EVOLVE_BUSY",
            "已有一轮自动进化在跑，请等它结束或先放弃当前会话",
        ));
    }
    struct RunGuard;
    impl Drop for RunGuard {
        fn drop(&mut self) {
            AUTO_RUNNING.store(false, Ordering::SeqCst);
        }
    }
    let _guard = RunGuard;

    let session = ensure_session(brief).await?;
    let steps = max_steps.unwrap_or(DEFAULT_MAX_STEPS).clamp(1, 40);
    let mut rep = run_auto_loop(app, &session, steps, tier).await;

    if rep.ok && auto_finish.unwrap_or(false) {
        match app {
            Some(a) => {
                emit_agent_log(Some(a), "🧪 编译通过，自动跑 cargo test --lib（全绿门禁）…".to_string());
                match crate::evolve::compile::evolve_compile_test(a.clone()).await {
                    Ok(t) if t.ok => {
                        emit_agent_log(Some(a), "📦 测试通过，开始前端构建 + release 构建 + 签名出包…".to_string());
                        match crate::evolve::compile::evolve_build_patch(a.clone()).await {
                            Ok(s) => {
                                rep.patch_zip = s.patch_zip.clone();
                                rep.state = s.state.clone();
                                if rep.summary.is_empty() {
                                    rep.summary = "自动进化完成，补丁包已生成，等待人类授权".into();
                                }
                            }
                            Err(e) => {
                                rep.ok = false;
                                rep.last_error = Some(format!("自动出包失败：{} {}", e.code, e.message));
                            }
                        }
                    }
                    Ok(t) => {
                        rep.ok = false;
                        rep.last_error = Some(format!("cargo test 未通过：{}", truncate_chars(&t.tail, 3000)));
                    }
                    Err(e) => {
                        rep.ok = false;
                        rep.last_error = Some(format!("cargo test 启动失败：{}", e.message));
                    }
                }
            }
            None => {
                let session_dir = PathBuf::from(&session.session_dir);
                match crate::evolve::compile::evolve_compile_test_nostream(session_dir).await {
                    Ok(t) if t.ok => {
                        if rep.summary.is_empty() {
                            rep.summary = "自动进化完成，编译与测试全绿".into();
                        }
                    }
                    Ok(t) => {
                        rep.ok = false;
                        rep.last_error = Some(format!("cargo test 未通过：{}", truncate_chars(&t.tail, 3000)));
                    }
                    Err(e) => {
                        rep.ok = false;
                        rep.last_error = Some(format!("cargo test 启动失败：{}", e.message));
                    }
                }
            }
        }
    }
    Ok(rep)
}

/// 选会话：终态则按 brief 新开；活跃态直接续跑；待授权/正在应用则拒绝（先处理上一轮）。
async fn ensure_session(brief: Option<String>) -> Result<crate::evolve::EvolveSession, AppError> {
    // 先自愈幽灵会话（沙箱被删/上次异常退出），否则会一直拿旧会话报「沙箱不存在」。
    let _ = crate::evolve::heal_stale_session();
    if let Ok(s) = crate::evolve::current_session() {
        match s.state.as_str() {
            "awaiting_approval" | "applying" => {
                return Err(AppError::new(
                    "EVOLVE_PENDING",
                    "已有补丁等待人类授权或正在应用，请先处理当前会话",
                ));
            }
            "applied" | "failed_rolled_back" | "rejected" | "failed" => {}
            _ => return Ok(s),
        }
    }
    let b = brief.unwrap_or_default().trim().to_string();
    if b.is_empty() {
        return Err(AppError::new(
            "EVOLVE_NO_BRIEF",
            "开启全自动进化需要填写进化目标（一句话说明要改什么）",
        ));
    }
    tokio::task::spawn_blocking(move || crate::evolve::evolve_start(b))
        .await
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?
}

/// 主循环：最多 `max_steps` 次模型调用；每次动作都回灌真实观察结果。
pub async fn run_auto_loop(
    app: Option<&tauri::AppHandle>,
    session: &crate::evolve::EvolveSession,
    max_steps: u32,
    tier: crate::evolve::sandbox::SandboxTier,
) -> AutoReport {
    let repo = PathBuf::from(&session.repo_dir);
    if !repo.is_dir() {
        return mk_report(
            session,
            false,
            0,
            0,
            false,
            String::new(),
            Some(format!("影子沙箱不存在：{}", session.repo_dir)),
        );
    }

    let brief = session.brief.clone();
    let tree = repo_tree(&repo);
    let seed = seed_candidates(&repo, &brief, 12);
    if !seed.is_empty() {
        emit_agent_log(
            app,
            format!("🎯 代码索引预筛命中 {} 个相关文件：{}", seed.len(), seed.join(", ")),
        );
    }
    let cfg = crate::bootstrap::pick_brain_config();
    let session_dir = PathBuf::from(&session.session_dir);

    // 预热：沙箱全新 target 首次全量 check 极慢（可达看门狗上限），先烘热一次，
    // 让后续每次 edit → check 走增量编译（十几秒级），否则步数被冷编译吃光、无法收敛。
    emit_agent_log(
        app,
        "🔥 预热：先跑一次沙箱 cargo check（冷编译，之后每次 edit 检查会很快）…".to_string(),
    );
    match run_check(app, &session_dir).await {
        Ok(o) => emit_agent_log(
            app,
            format!(
                "✅ 预热完成（check {}），沙箱 target 已烘热，后续 edit 检查走增量编译",
                if o.ok { "通过" } else { "失败，交给模型修复" }
            ),
        ),
        Err(e) => emit_agent_log(app, format!("⚠️ 预热 check 启动失败：{}", e.message)),
    }

    let mut history: Vec<String> = Vec::new();
    let mut last_obs = "（尚无动作）".to_string();
    let mut last_check_ok = false;
    let mut edits = 0u32;
    let mut parse_failures = 0u32;
    let mut build_fail_streak = 0u32;
    let mut summary = String::new();

    emit_agent_log(
        app,
        format!("🛡️ 沙箱档位：{}（写操作{}）", tier.label(), if tier.allows_write() { "允许" } else { "禁止" }),
    );

    for step in 1..=max_steps {
        let rounds = crate::evolve::current_session()
            .map(|s| s.mutate_rounds)
            .unwrap_or(session.mutate_rounds);
        let system = system_with_budget(max_steps, step, max_steps.saturating_sub(rounds.min(max_steps - step)));
        let prompt = build_prompt(
            &brief,
            &tree,
            &seed,
            &changed_summary(&session_dir),
            &history,
            &last_obs,
            rounds,
        );
        emit_agent_log(
            app,
            format!(
                "🧠 第 {step} 步：请求模型（已改 {edits} 处，变异轮 {rounds}/{max_rounds}，剩余 {remaining} 步）…",
                max_rounds = crate::evolve::compile::MAX_MUTATE_ROUNDS,
                remaining = max_steps.saturating_sub(step),
            ),
        );

        let reply = match chat_with_retry(app, &cfg, &system, &prompt).await {
            Ok(t) => t,
            Err(e) => {
                return mk_report(
                    session,
                    false,
                    step,
                    edits,
                    last_check_ok,
                    summary,
                    Some(format!("第 {step} 步调用模型失败：{} {}", e.code, e.message)),
                );
            }
        };

        let action = match parse_action(&reply) {
            Ok(a) => {
                parse_failures = 0;
                a
            }
            Err(msg) => {
                parse_failures += 1;
                last_obs = format!("动作解析失败：{msg}");
                history.push(format!("step {step}: 解析失败"));
                emit_agent_log(app, format!("⚠️ 第 {step} 步动作无法解析：{msg}"));
                if parse_failures >= MAX_CONSECUTIVE_PARSE_FAILURES {
                    return mk_report(
                        session,
                        false,
                        step,
                        edits,
                        last_check_ok,
                        summary,
                        Some(format!("连续 {parse_failures} 次无法解析模型动作，已中止")),
                    );
                }
                continue;
            }
        };

        match action {
            AgentAction::List { path } => {
                last_obs = match list_dir_inner(&repo, &path) {
                    Ok(s) => format!("目录 {path}：\n{s}"),
                    Err(e) => format!("list 失败（{path}）：{}", e.message),
                };
                history.push(format!("step {step}: list {path}"));
                emit_agent_log(app, format!("📂 第 {step} 步：list {path}"));
            }
            AgentAction::Read { path } => {
                last_obs = match read_file_inner(&repo, &path) {
                    Ok(s) => format!("文件 {path}：\n{s}"),
                    Err(e) => format!("read 失败（{path}）：{}", e.message),
                };
                history.push(format!("step {step}: read {path}"));
                emit_agent_log(app, format!("📖 第 {step} 步：read {path}"));
            }
            AgentAction::Edit {
                path,
                search,
                replace,
            } => {
                // ④ 档位闸门：只读档禁止一切写动作。
                if !tier.allows_write() {
                    last_obs = format!(
                        "当前为{}档（禁止写操作），不能 edit。请改用 list/read 观察，或换到工作区/全权档再改码。",
                        tier.label()
                    );
                    history.push(format!("step {step}: edit {path} 被档位拦截（{}）", tier.label()));
                    emit_agent_log(app, format!("⛔ 第 {step} 步：{}档禁写，edit 被拦截", tier.label()));
                    continue;
                }
                let rounds = crate::evolve::current_session()
                    .map(|s| s.mutate_rounds)
                    .unwrap_or(session.mutate_rounds);
                if rounds >= crate::evolve::compile::MAX_MUTATE_ROUNDS {
                    return mk_report(
                        session,
                        false,
                        step,
                        edits,
                        last_check_ok,
                        summary,
                        Some(format!(
                            "变异轮数已达上限（{} 轮），自动改码停止，请人工检查沙箱",
                            crate::evolve::compile::MAX_MUTATE_ROUNDS
                        )),
                    );
                }
                match apply_edit_inner(session, &path, &search, &replace) {
                    Ok(r) if r.ok && r.applied > 0 => {
                        edits += 1;
                        emit_agent_log(
                            app,
                            format!("✏️ 第 {step} 步：{path} 应用 {} 个补丁块 → 自动 cargo check", r.applied),
                        );
                        match run_check(app, &session_dir).await {
                            Ok(o) => {
                                last_check_ok = o.ok;
                                build_fail_streak = if o.ok { 0 } else { build_fail_streak.saturating_add(1) };
                                let chain_name = check_chain_label(&session_dir);
                                if build_fail_streak >= MAX_CONSECUTIVE_CHECK_FAILS {
                                    last_obs = format!(
                                        "{} 连续失败 {} 次，停止自动修复，把剩余错误如实汇报：\n{}",
                                        chain_name,
                                        build_fail_streak,
                                        truncate_chars(&o.tail, MAX_CONTEXT_CHARS / 2)
                                    );
                                } else {
                                    last_obs = format!(
                                        "{} {}（第 {}/{} 次）：\n{}",
                                        chain_name,
                                        if o.ok { "通过" } else { "失败" },
                                        build_fail_streak,
                                        MAX_CONSECUTIVE_CHECK_FAILS,
                                        truncate_chars(&o.tail, MAX_CONTEXT_CHARS / 2)
                                    );
                                }
                            }
                            Err(e) => {
                                last_check_ok = false;
                                build_fail_streak = build_fail_streak.saturating_add(1);
                                last_obs = format!("构建检查启动失败：{}", e.message);
                            }
                        }
                        history.push(format!(
                            "step {step}: edit {path} (+{} 块) → check {}",
                            r.applied,
                            if last_check_ok { "ok" } else { "fail" }
                        ));
                    }
                    Ok(r) => {
                        let failures = r
                            .failures
                            .iter()
                            .map(|f| format!("[{}] {}", f.code, f.message))
                            .collect::<Vec<_>>()
                            .join("；");
                        last_obs = format!(
                            "edit 未应用：{}。search 必须与文件原文匹配，请先 read 再复制准确片段。",
                            if failures.is_empty() { "没有命中补丁块" } else { failures.as_str() }
                        );
                        history.push(format!("step {step}: edit {path} 未命中"));
                        emit_agent_log(app, format!("⚠️ 第 {step} 步：{path} 补丁未命中"));
                    }
                    Err(e) => {
                        last_obs = format!("edit 失败（{path}）：{}", e.message);
                        history.push(format!("step {step}: edit {path} 失败"));
                        emit_agent_log(app, format!("⚠️ 第 {step} 步：edit {path} 失败：{}", e.message));
                    }
                }
                restore_mutating_state();
            }
            AgentAction::Check => {
                match run_check(app, &session_dir).await {
                    Ok(o) => {
                        last_check_ok = o.ok;
                        build_fail_streak = if o.ok { 0 } else { build_fail_streak.saturating_add(1) };
                        let chain_name = check_chain_label(&session_dir);
                        last_obs = format!(
                            "{} {}（第 {}/{} 次）：\n{}",
                            chain_name,
                            if o.ok { "通过" } else { "失败" },
                            build_fail_streak,
                            MAX_CONSECUTIVE_CHECK_FAILS,
                            truncate_chars(&o.tail, MAX_CONTEXT_CHARS / 2)
                        );
                    }
                    Err(e) => {
                        last_check_ok = false;
                        build_fail_streak = build_fail_streak.saturating_add(1);
                        last_obs = format!("构建检查启动失败：{}", e.message);
                    }
                }
                history.push(format!(
                    "step {step}: check {}",
                    if last_check_ok { "ok" } else { "fail" }
                ));
                emit_agent_log(
                    app,
                    format!(
                        "🔍 第 {step} 步：{} {}",
                        check_chain_label(&session_dir),
                        if last_check_ok { "通过" } else { "失败" }
                    ),
                );
                restore_mutating_state();
            }
            AgentAction::Finish { summary: s } => {
                if last_check_ok {
                    summary = s;
                    restore_mutating_state();
                    emit_agent_log(app, format!("✅ 第 {step} 步：模型判定完成 — {summary}"));
                    return mk_report(session, true, step, edits, true, summary, None);
                }
                last_obs = "check 尚未通过，不能 finish。请先修复编译错误，再调用 finish。".to_string();
                history.push(format!("step {step}: finish 被拒绝（check 未通过）"));
                emit_agent_log(app, format!("⛔ 第 {step} 步：check 未通过，finish 被拒绝"));
            }
        }

        last_obs = truncate_chars(&last_obs, MAX_CONTEXT_CHARS / 2);
        if history.len() > MAX_HISTORY_ENTRIES {
            let drop_n = history.len() - MAX_HISTORY_ENTRIES;
            history.drain(0..drop_n);
        }
    }

    mk_report(
        session,
        last_check_ok,
        max_steps,
        edits,
        last_check_ok,
        summary,
        if last_check_ok {
            None
        } else {
            Some(format!("达到步数上限（{max_steps}）仍未编译通过"))
        },
    )
}

/// 模型调用带重试：本地免费网关偶发 502/超时（文档已知限制），单次失败就中止会让整轮
/// 自动进化白跑。最多试 3 次，间隔 3s，全部失败才把最后错误抛回。
async fn chat_with_retry(
    app: Option<&tauri::AppHandle>,
    cfg: &crate::brain::BrainConfig,
    system: &str,
    prompt: &str,
) -> Result<String, AppError> {
    let mut last: Option<AppError> = None;
    for attempt in 1..=3u32 {
        match crate::brain::chat(cfg, system, prompt, crate::brain::MAX_TOKENS_GENERATION).await {
            Ok(t) => return Ok(t),
            Err(e) => {
                emit_agent_log(
                    app,
                    format!(
                        "⚠️ 第 {attempt}/3 次模型调用失败（{} {}），3s 后重试…",
                        e.code, e.message
                    ),
                );
                last = Some(e);
                if attempt < 3 {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| AppError::internal().with_detail("模型调用全部失败")))
}

fn system_with_budget(max_steps: u32, step: u32, remaining_budget: u32) -> String {
    format!(
        "{AGENT_SYSTEM}\n\n\
         预算约束：本轮共 {max_steps} 步，当前是第 {step} 步，剩余约 {remaining_budget} 步。\
         剩余少时请果断：定位到目标就 edit 最小改动 → check 过就 finish，\
         别再漫无目的 list/read。",
    )
}

fn build_prompt(
    brief: &str,
    tree: &str,
    seed: &[String],
    changed: &str,
    history: &[String],
    last_obs: &str,
    rounds: u32,
) -> String {
    let hist = if history.is_empty() {
        "（无）".to_string()
    } else {
        truncate_chars(&history.join("\n"), MAX_CONTEXT_CHARS / 3)
    };
    let seed_section = if seed.is_empty() {
        "（未命中，需自行 list 探索）".to_string()
    } else {
        seed.join("\n")
    };
    format!(
        "【进化目标】\n{brief}\n\n\
         【仓库结构（截断）】\n{tree}\n\n\
         【代码索引预筛 · 相关文件】\n{seed_section}\n\n\
         【当前已改文件】\n{changed}\n\n\
         【变异轮数】{rounds}/{max_rounds}\n\n\
         【动作历史】\n{hist}\n\n\
         【上一步结果】\n{last_obs}\n\n\
         请输出下一步动作（仅一个 JSON 对象）：",
        max_rounds = crate::evolve::compile::MAX_MUTATE_ROUNDS
    )
}

/// 低成本预筛相关文件（不建重型索引、不碰活仓库）：文件名精确命中路径段 → 最高，
/// basename 含关键词 → 次之，内容 git grep → 最低。按相关性排序后取前 cap，
/// **绝不按字母序盲切**（会把真正的目标文件切掉——上一轮就是这么漏掉 agent.rs 的）。
fn seed_candidates(repo: &Path, brief: &str, cap: usize) -> Vec<String> {
    let tokens = tokenize_brief(brief);
    if tokens.is_empty() {
        return Vec::new();
    }
    let git = crate::evolve::sandbox::git_bin();

    let mut all_files: Vec<String> = Vec::new();
    if let Ok(out) = Command::new(&git)
        .current_dir(repo)
        .args(["ls-files", "--", "app/src", "app/src-tauri/src"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let p = line.trim();
                if !p.is_empty() {
                    all_files.push(p.to_string());
                }
            }
        }
    }

    // 优先级：p0 = 带斜杠的路径 token 对整条路径做子串匹配（如 "evolve/mod.rs" 精确命中，
    // 极少泛滥）+ 含点的文件名 token 对路径段精确匹配（如 "mod.rs" == 段）。其余交给内容 grep。
    // 明确**不做** basename 粗匹配：那会让 "app/src/brain/tests" 这类通用词淹没真正目标。
    let path_tokens: Vec<&str> = tokens.iter().filter(|t| t.contains('/')).map(|s| s.as_str()).collect();
    let name_tokens: Vec<&str> = tokens.iter().filter(|t| !t.contains('/') && t.contains('.')).map(|s| s.as_str()).collect();
    let mut scored: Vec<(u8, String)> = Vec::new();
    for f in &all_files {
        let segments: Vec<&str> = f.split('/').collect();
        let lower = f.to_lowercase();
        let p0 = path_tokens.iter().any(|t| lower.contains(&t.to_lowercase()))
            || name_tokens
                .iter()
                .any(|t| segments.iter().any(|s| s.eq_ignore_ascii_case(t)));
        if p0 {
            scored.push((0u8, f.clone()));
        }
    }

    // 优先级 2：内容 grep（仅 ASCII 标识符 token，CJK 不 grep）
    for t in tokens.iter().filter(|t| {
        t.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    }) {
        if let Ok(out) = Command::new(&git)
            .current_dir(repo)
            .args(["grep", "-il", "--", t, "--", "app/src", "app/src-tauri/src"])
            .output()
        {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let p = line.trim();
                    if !p.is_empty() {
                        scored.push((2u8, p.to_string()));
                    }
                }
            }
        }
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut out: Vec<String> = Vec::new();
    for (_, f) in scored {
        if seen.insert(f.clone()) {
            out.push(f);
            if out.len() >= cap {
                break;
            }
        }
    }

    // BM25 语义索引补充（平台自研 code_index.rs，非外部印记）：活仓库路径固定 → 索引缓存可复用；
    // 命中文件的相对路径在沙箱（同一 HEAD clone）同样存在。只收平台源码，避免 dist/构建产物误命中。
    // git grep 精确种子优先，BM25 语义召回补充未命中者，直至 cap。
    if out.len() < cap {
        if let Some(live) = crate::evolve::sandbox::live_repo_root() {
            if let Ok(search) = crate::commands::code_index::search_index(&live, brief, cap) {
                for hit in search.hits {
                    if out.len() >= cap {
                        break;
                    }
                    let p = hit.path.clone();
                    let is_src = p.starts_with("app/src/") || p.starts_with("app/src-tauri/src/");
                    if is_src && seen.insert(p.clone()) {
                        out.push(p);
                    }
                }
            }
        }
    }
    out
}

/// 把 brief 拆成检索词：保留 字母数字/下划线/点/斜杠/连字符 片段，去掉常见虚词。
fn tokenize_brief(brief: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "给", "为", "一个", "个", "的", "在", "和", "与", "并", "及", "要", "想", "让", "用", "把",
        "从", "对", "往", "这", "那", "请", "该", "需要", "支持", "追加", "一行", "注释", "升级", "优化",
        "修改", "修复", "新增", "添加", "实现", "让", "能", "使", "可以", "以及", "或者",
    ];
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut flush = |cur: &mut String| {
        if cur.len() >= 2 && !STOP.contains(&cur.as_str()) {
            out.push(cur.clone());
        }
        cur.clear();
    };
    for ch in brief.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '.' || ch == '/' || ch == '-' {
            cur.push(ch.to_ascii_lowercase());
        } else {
            flush(&mut cur);
        }
    }
    flush(&mut cur);
    out.sort();
    out.dedup();
    out
}

fn restore_mutating_state() {
    let Ok(mut s) = crate::evolve::current_session() else {
        return;
    };
    if matches!(s.state.as_str(), "compiling" | "testing" | "packaging" | "cloning") {
        s.state = "mutating".into();
        let _ = crate::evolve::update_session(s);
    }
}

fn mk_report(
    session: &crate::evolve::EvolveSession,
    ok: bool,
    steps: u32,
    edits: u32,
    last_check_ok: bool,
    summary: String,
    last_error: Option<String>,
) -> AutoReport {
    let state = crate::evolve::current_session()
        .map(|s| s.state)
        .unwrap_or_else(|_| session.state.clone());
    AutoReport {
        session_id: session.id.clone(),
        ok,
        steps,
        edits,
        last_check_ok,
        summary,
        last_error,
        patch_zip: None,
        state,
    }
}

fn emit_agent_log(app: Option<&tauri::AppHandle>, line: String) {
    if let Some(a) = app {
        let _ = a.emit(
            "evolve://log",
            json!({ "stage": "agent", "stream": "info", "line": line }),
        );
    } else {
        // CLI/测试：无 UI 可 emit，落到 stderr 便于诊断进度（不阻塞，测试默认捕获）。
        eprintln!("[evolve-agent] {line}");
    }
}

/// 跑沙箱构建检查：WebToExe 自进化走既有 cargo 专用路径（`--release --offline` + 独立 target），
/// 其他仓库走通用构建链自动探测（①功能：cargo/dotnet/go/npm/tsc/cmake/make/py 结构化错误回灌）。
async fn run_check(
    app: Option<&tauri::AppHandle>,
    session_dir: &Path,
) -> Result<crate::evolve::compile::CompileOutcome, AppError> {
    let repo = crate::evolve::sandbox::repo_dir(session_dir);
    // WebToExe 布局：Rust 侧在 `app/src-tauri/Cargo.toml`（非根 `src-tauri/`），必须精确识别，
    // 否则会误走通用构建链（不设 Tauri dist/launcher 构建产物 → generate_context 必失败）。
    let is_wte = repo.join("app/src-tauri/Cargo.toml").is_file() && repo.join("app/package.json").is_file();
    if is_wte {
        match app {
            Some(a) => crate::evolve::compile::evolve_compile_check(a.clone()).await,
            None => crate::evolve::compile::evolve_compile_check_nostream(session_dir.to_path_buf()).await,
        }
    } else {
        crate::evolve::compile::run_generic_build_check(session_dir.to_path_buf()).await
    }
}

/// 当前沙箱应显示的构建链名（用于状态/日志，避免硬编码 "cargo check"）。
fn check_chain_label(session_dir: &Path) -> String {
    let repo = crate::evolve::sandbox::repo_dir(session_dir);
    let chains = crate::evolve::build_chain::detect_build_chain(&repo);
    if chains.is_empty() {
        return "构建检查".to_string();
    }
    chains[0].name.clone()
}

// ---------- 动作解析 ----------

/// 容错解析：纯 JSON → 围栏 JSON → 文本里夹带的第一个合法 JSON 对象。
pub fn parse_action(text: &str) -> Result<AgentAction, String> {
    if let Some(v) = extract_json_object(text) {
        return action_from_json(&v);
    }
    if let Some(a) = parse_text_edit(text) {
        return Ok(a);
    }
    Err("没有找到可解析的动作；请只输出一个 {\"action\":...} JSON 对象".into())
}

fn action_from_json(v: &Value) -> Result<AgentAction, String> {
    let action = v
        .get("action")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    match action.as_str() {
        "list" => Ok(AgentAction::List {
            path: normalize_path(&required_str(v, "path")?),
        }),
        "read" => Ok(AgentAction::Read {
            path: normalize_path(&required_str(v, "path")?),
        }),
        "edit" => {
            let path = normalize_path(&required_str(v, "path")?);
            let search = v.get("search").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let replace = v
                .get("replace")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if search.trim().is_empty() {
                return Err("edit 缺少 search（待替换的原文片段）".into());
            }
            Ok(AgentAction::Edit {
                path,
                search,
                replace,
            })
        }
        "check" => Ok(AgentAction::Check),
        "finish" => Ok(AgentAction::Finish {
            summary: v
                .get("summary")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
        }),
        other => Err(format!(
            "未知 action：{other}（只允许 list/read/edit/check/finish）"
        )),
    }
}

fn required_str(v: &Value, key: &str) -> Result<String, String> {
    let s = v.get(key).and_then(|x| x.as_str()).unwrap_or("").trim();
    if s.is_empty() {
        return Err(format!("缺少 {key}"));
    }
    Ok(s.to_string())
}

/// 兜底格式（模型更擅长复制原文）：
/// ```text
/// FILE: app/src/x.ts
/// <<<<<<< SEARCH
/// ...
/// =======
/// ...
/// >>>>>>> REPLACE
/// ```
fn parse_text_edit(text: &str) -> Option<AgentAction> {
    let path = text.lines().find_map(|l| {
        l.trim()
            .strip_prefix("FILE:")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    })?;
    let block = patch::parse_blocks(text).into_iter().next()?;
    Some(AgentAction::Edit {
        path: normalize_path(&path),
        search: block.search,
        replace: block.replace,
    })
}

/// 从任意文本里提取第一个合法 JSON 对象（字符串内的花括号不误判）。
pub fn extract_json_object(text: &str) -> Option<Value> {
    let t = text.trim().trim_start_matches('\u{feff}');
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        if v.is_object() {
            return Some(v);
        }
    }
    let bytes = t.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b != b'{' {
            continue;
        }
        if let Some(end) = match_brace(t, i) {
            if let Ok(v) = serde_json::from_str::<Value>(&t[i..=end]) {
                if v.is_object() {
                    return Some(v);
                }
            }
        }
    }
    None
}

/// 从 `start` 处的 `{` 找到配对的 `}`（识别字符串与转义）。
fn match_brace(s: &str, start: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escaped = false;
    let mut i = start;
    while i < b.len() {
        let c = b[i];
        if in_str {
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if c == b'"' {
                in_str = false;
            }
        } else {
            match c {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(i);
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn normalize_path(p: &str) -> String {
    p.trim().trim_start_matches("./").replace('\\', "/")
}

// ---------- 沙箱内读写（全部经三重路径收口） ----------

fn list_dir_inner(repo: &Path, rel: &str) -> Result<String, AppError> {
    let target = crate::evolve::sandbox::resolve_inside(repo, rel)?;
    crate::evolve::sandbox::guard_no_symlink_escape(repo, &target)?;
    if !target.is_dir() {
        return Err(AppError::new(
            "EVOLVE_NOT_DIR",
            format!("沙箱内不是目录：{rel}"),
        ));
    }
    let mut names: Vec<String> = std::fs::read_dir(&target)
        .map_err(|e| AppError::internal().with_detail(format!("读取目录失败：{e}")))?
        .flatten()
        .map(|e| {
            let p = e.path();
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if p.is_dir() {
                format!("{name}/")
            } else {
                name
            }
        })
        .collect();
    names.sort();
    if names.is_empty() {
        return Ok("（空目录）".into());
    }
    names.truncate(200);
    Ok(names.join("\n"))
}

fn read_file_inner(repo: &Path, rel: &str) -> Result<String, AppError> {
    let target = crate::evolve::sandbox::resolve_inside(repo, rel)?;
    crate::evolve::sandbox::guard_no_symlink_escape(repo, &target)?;
    if !target.is_file() {
        return Err(AppError::new(
            "EVOLVE_FILE_MISSING",
            format!("沙箱内不存在文件：{rel}"),
        ));
    }
    let bytes = std::fs::read(&target)
        .map_err(|e| AppError::internal().with_detail(format!("读取沙箱文件失败：{e}")))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::new("EVOLVE_FILE_BINARY", format!("非 UTF-8 文件，已跳过：{rel}")))?;
    Ok(truncate_chars(&text, MAX_FILE_CHARS))
}

fn apply_edit_inner(
    session: &crate::evolve::EvolveSession,
    path: &str,
    search: &str,
    replace: &str,
) -> Result<patch::ApplyPatchResult, AppError> {
    let repo = PathBuf::from(&session.repo_dir);
    let target = crate::evolve::sandbox::resolve_inside(&repo, path)?;
    crate::evolve::sandbox::guard_no_symlink_escape(&repo, &target)?;
    if !target.is_file() {
        return Err(AppError::new(
            "EVOLVE_FILE_MISSING",
            format!("影子沙箱内目标文件不存在：{path}"),
        ));
    }
    let original = std::fs::read_to_string(&target)
        .map_err(|e| AppError::internal().with_detail(format!("读取沙箱文件失败：{e}")))?;
    let blocks = vec![patch::PatchBlock {
        search: search.to_string(),
        replace: replace.to_string(),
        index: 0,
    }];
    let result = patch::apply_blocks(&original, &blocks);
    if result.ok && result.applied > 0 {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        std::fs::write(&target, &result.new_code)
            .map_err(|e| AppError::internal().with_detail(format!("写入沙箱文件失败：{e}")))?;
        crate::evolve::bump_mutate_round()?;
    }
    Ok(result)
}

// ---------- 上下文构建 ----------

fn changed_summary(session_dir: &Path) -> String {
    match crate::evolve::sandbox::changed_files(session_dir) {
        Ok(files) if !files.is_empty() => files
            .iter()
            .map(|f| format!("{} {}", f.status.trim(), f.path))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => "（尚无改动）".to_string(),
    }
}

fn repo_tree(repo: &Path) -> String {
    let mut buf = String::new();
    for sub in ["app/src", "app/src-tauri/src"] {
        let base = repo.join(sub);
        if !base.is_dir() {
            continue;
        }
        let mut lines = Vec::new();
        walk(&base, &base, 1, 3, &mut lines, MAX_TREE_ENTRIES);
        buf.push_str(sub);
        buf.push('\n');
        for l in &lines {
            buf.push_str("  ");
            buf.push_str(l);
            buf.push('\n');
        }
        if buf.chars().count() >= MAX_CONTEXT_CHARS {
            break;
        }
    }
    if buf.trim().is_empty() {
        buf.push_str("（未找到 app/src 或 app/src-tauri/src，请用 list 动作探索仓库根）");
    }
    truncate_chars(&buf, MAX_CONTEXT_CHARS)
}

fn walk(
    base: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    out: &mut Vec<String>,
    cap: usize,
) {
    if depth > max_depth || out.len() >= cap {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort_by(|a, b| {
        let ad = a.is_dir();
        let bd = b.is_dir();
        bd.cmp(&ad).then_with(|| a.file_name().cmp(&b.file_name()))
    });
    for p in entries {
        if out.len() >= cap {
            return;
        }
        let Some(name) = p.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        if is_noise_dir(&name) {
            continue;
        }
        let rel = p.strip_prefix(base).unwrap_or(&p);
        let rel_s = rel.to_string_lossy().replace('\\', "/");
        if p.is_dir() {
            out.push(format!("{rel_s}/"));
            walk(base, &p, depth + 1, max_depth, out, cap);
        } else {
            out.push(rel_s);
        }
    }
}

fn is_noise_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | "target" | "dist" | ".git" | "__pycache__" | ".vite"
    )
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let head: String = s.chars().take(max).collect();
    format!("{head}\n…（已截断）")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_json_plain_fenced_and_prose() {
        let plain = r#"{"action":"check"}"#;
        assert_eq!(
            extract_json_object(plain).unwrap().get("action").unwrap(),
            "check"
        );

        let fenced = "好的，下一步：\n```json\n{\"action\":\"list\",\"path\":\"app/src\"}\n```";
        assert_eq!(
            extract_json_object(fenced).unwrap().get("path").unwrap(),
            "app/src"
        );

        // 字符串内部的花括号不能被当成对象边界
        let tricky = r#"{"action":"edit","path":"a.ts","search":"if (x) { y(); }","replace":"z();"}"#;
        let v = extract_json_object(tricky).unwrap();
        assert_eq!(v.get("action").unwrap(), "edit");
    }

    #[test]
    fn parse_action_variants() {
        assert_eq!(
            parse_action(r#"{"action":"list","path":"app/src"}"#).unwrap(),
            AgentAction::List {
                path: "app/src".into()
            }
        );
        assert_eq!(
            parse_action(r#"{"action":"read","path":"./app/src/x.ts"}"#).unwrap(),
            AgentAction::Read {
                path: "app/src/x.ts".into()
            }
        );
        assert_eq!(
            parse_action(r#"{"action":"edit","path":"a.rs","search":"a","replace":"b"}"#).unwrap(),
            AgentAction::Edit {
                path: "a.rs".into(),
                search: "a".into(),
                replace: "b".into()
            }
        );
        assert_eq!(parse_action(r#"{"action":"check"}"#).unwrap(), AgentAction::Check);
        assert_eq!(
            parse_action(r#"{"action":"finish","summary":"done"}"#).unwrap(),
            AgentAction::Finish {
                summary: "done".into()
            }
        );
    }

    #[test]
    fn parse_action_rejects_bad_input() {
        assert!(parse_action("我认为应该修改 brain.rs").is_err());
        assert!(parse_action(r#"{"action":"shell","cmd":"rm -rf /"}"#).is_err());
        assert!(parse_action(r#"{"action":"edit","path":"a.rs","search":""}"#).is_err());
        assert!(parse_action(r#"{"action":"read"}"#).is_err());
    }

    #[test]
    fn parse_text_edit_fallback() {
        let text = "先改这个文件\nFILE: app/src/x.ts\n<<<<<<< SEARCH\nold line\n=======\nnew line\n>>>>>>> REPLACE\n";
        match parse_action(text).unwrap() {
            AgentAction::Edit {
                path,
                search,
                replace,
            } => {
                assert_eq!(path, "app/src/x.ts");
                assert_eq!(search, "old line");
                assert_eq!(replace, "new line");
            }
            other => panic!("expected edit, got {other:?}"),
        }
    }

    #[test]
    fn truncate_respects_chars() {
        let s = "中文abc";
        assert_eq!(truncate_chars(s, 10), s);
        let t = truncate_chars(s, 3);
        assert!(t.starts_with("中文a"));
        assert!(t.contains("已截断"));
    }

    #[test]
    fn repo_tree_lists_sources_and_skips_noise() {
        let dir = std::env::temp_dir().join(format!("wte-evolve-tree-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("app/src/stores")).unwrap();
        std::fs::create_dir_all(dir.join("app/src/node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join("app/src-tauri/src/evolve")).unwrap();
        std::fs::write(dir.join("app/src/stores/agent.ts"), "x").unwrap();
        std::fs::write(dir.join("app/src-tauri/src/evolve/mod.rs"), "x").unwrap();

        let tree = repo_tree(&dir);
        assert!(tree.contains("app/src"));
        assert!(tree.contains("stores/agent.ts"));
        assert!(tree.contains("app/src-tauri/src"));
        assert!(tree.contains("evolve/mod.rs"));
        assert!(!tree.contains("node_modules"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tokenize_brief_keeps_identifiers_drops_stopwords() {
        let t = tokenize_brief("给 agent.rs 的 tests 模块追加一行注释");
        assert!(t.contains(&"agent.rs".to_string()), "应保留文件名 token：{t:?}");
        assert!(t.contains(&"tests".to_string()), "应保留标识符：{t:?}");
        assert!(!t.contains(&"追加".to_string()), "虚词应丢弃：{t:?}");
        assert!(!t.contains(&"的".to_string()));
        assert!(!t.contains(&"给".to_string()));
    }

    #[test]
    fn tokenize_brief_dedups_and_lowercases() {
        let t = tokenize_brief("Brain.rs brain.rs");
        assert_eq!(t.len(), 1, "应去重并小写：{t:?}");
        assert_eq!(t[0], "brain.rs");
    }

    /// 探针：确认种子在活仓库上真的能命中目标文件（排除「种子为空导致模型失明」）。
    /// 目标必须是**已跟踪**文件（沙箱是 git clone 的 HEAD，未跟踪新文件不在其中）。
    #[test]
    #[ignore = "manual-probe: 探针：需要活仓库源码，人工触发"]
    fn probe_seed_matches_target_on_live_repo() {
        let Some(repo) = crate::evolve::sandbox::live_repo_root() else {
            eprintln!("[PROBE] 无活仓库");
            return;
        };
        let brief = "给 app/src-tauri/src/evolve/mod.rs 顶部注释追加一行 // smoke marker";
        let seed = seed_candidates(&repo, brief, 12);
        eprintln!("[PROBE] 种子命中 {} 个：{}", seed.len(), seed.join(", "));
        assert!(
            seed.iter().any(|p| p.contains("evolve/mod.rs")),
            "种子应命中 evolve/mod.rs，实际：{seed:?}"
        );
    }

    /// 真实冒烟①：模型可达性（需网络）。`WTE_EVOLVE_SMOKE=1` 时才跑。
    #[tokio::test]
    #[ignore = "requires-net: 真实冒烟：需要在线模型，WTE_EVOLVE_SMOKE=1"]
    async fn smoke_llm_reachable() {
        if std::env::var("WTE_EVOLVE_SMOKE").as_deref() != Ok("1") {
            eprintln!("[SKIP] WTE_EVOLVE_SMOKE != 1");
            return;
        }
        let cfg = crate::bootstrap::pick_brain_config();
        let r = crate::brain::chat(&cfg, AGENT_SYSTEM, "只输出 {\"action\":\"check\"}", 1024).await;
        match &r {
            Ok(t) => {
                let head: String = t.chars().take(120).collect();
                eprintln!("[SMOKE] LLM 可达，返回 {} 字符：{head}", t.chars().count());
            }
            Err(e) => eprintln!("[SMOKE] LLM 不可达：{} {}", e.code, e.message),
        }
        assert!(r.is_ok(), "模型不可达，无法进行完整冒烟");
    }

    /// 真实冒烟②：完整回路（clone 沙箱 → 模型定位/读码/改码 → 自动 cargo check）。
    /// 需开发机源码 + git + node_modules + 在线模型；可能耗时数分钟。
    #[tokio::test]
    #[ignore = "requires-toolchain: 真实冒烟：clone+模型+edit+cargo check，分钟级"]
    async fn smoke_full_loop_real() {
        if std::env::var("WTE_EVOLVE_SMOKE").as_deref() != Ok("1") {
            eprintln!("[SKIP] WTE_EVOLVE_SMOKE != 1");
            return;
        }
        let brief = "给 app/src-tauri/src/evolve/mod.rs 顶部注释追加一行 // smoke marker".to_string();
        let session = match crate::evolve::evolve_start(brief) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[SMOKE] 无法开启会话（可能有未处理会话）：{} {}", e.code, e.message);
                return;
            }
        };
        eprintln!(
            "[SMOKE] 会话 {} 状态={} repo={}",
            session.id, session.state, session.repo_dir
        );
        let steps: u32 = std::env::var("WTE_EVOLVE_SMOKE_STEPS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(24);
        let report = run_auto_loop(None, &session, steps, crate::evolve::sandbox::SandboxTier::Workspace).await;
        eprintln!(
            "[SMOKE] 报告 ok={} steps={} edits={} last_check_ok={} err={:?} state={}",
            report.ok, report.steps, report.edits, report.last_check_ok, report.last_error, report.state
        );
        assert!(report.steps >= 1, "回路至少跑了一步");
    }
}
