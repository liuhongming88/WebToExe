//! 副大脑与模型战绩相关命令：配置读写、报错清洗、连通性测试、自动路由与战绩记录。

use crate::brain::{self, BrainConfig, ConnectionOutcome, SquashOutcome};
use crate::error::AppError;
use crate::model_stats::{self, ModelStat, ModelStats};
use crate::roundtable;
use crate::AppState;

/// 自愈产物的跨站点污染守卫（真机 11-19 04:39 现场）：
/// 豆包输入框失效时，副脑从精简 DOM 里推出来的是 `#qianwen-main-area textarea`，
/// 然后被原样写进豆包的 adapter —— 于是豆包永久匹配不上，每次重挂载都带着错的选择器，
/// 之后每一轮都「发送失败：输入框未被清空」。
/// 选择器里带别的站点标识就直接拒绝，宁可不自愈（交给 API 兜底），也不能污染配置。
fn foreign_site_conflict(site_id: &str, selector: &str) -> Option<&'static str> {
    const TOKENS: [(&str, &[&str]); 4] = [
        ("doubao", &["doubao"]),
        ("deepseek", &["deepseek"]),
        ("qianwen", &["qianwen", "tongyi"]),
        ("kimi", &["kimi", "moonshot"]),
    ];
    // 站点 id 与选择器标识词不是一套：内置 id 叫 tongyi，选择器里却是 qianwen/main-area。
    // 不做归一化就会把「千问用千问自己的选择器」误判成跨站污染。
    let key = match site_id {
        "tongyi" => "qianwen",
        "moonshot" => "kimi",
        other => other,
    };
    let low = selector.to_lowercase();
    for (sid, toks) in TOKENS {
        if sid == key {
            continue;
        }
        for t in toks {
            if low.contains(t) {
                return Some(sid);
            }
        }
    }
    None
}

/// RPA 自愈：网页改版导致选择器失效时，让副脑 API 从精简 DOM 中找新选择器。
/// 失败返回 Err（如副脑未配置），前端提示用户手动干预。
#[tauri::command]
pub async fn heal_selector(
    state: tauri::State<'_, AppState>,
    site_id: String,
    kind: String,
    dom: String,
) -> Result<serde_json::Value, AppError> {
    if kind != "input" && kind != "reply" {
        return Err(AppError::new("HEAL_INVALID", "kind 只能是 input / reply"));
    }
    let field = if kind == "input" {
        "input_selector"
    } else {
        "reply_selector"
    };
    let old =
        crate::web_sites::effective_selector(&state.adapters, &site_id, field).unwrap_or_default();
    let new_selector = brain::heal_selector(&kind, &old, &dom).await?;
    // 跨站点污染守卫：选择器指向别的站点就拒绝落盘
    if let Some(other) = foreign_site_conflict(&site_id, &new_selector) {
        return Err(AppError::new(
            "HEAL_CROSS_SITE",
            format!(
                "自愈选择器指向 {other} 站点（{new_selector}），与当前 {site_id} 不符，已拒绝覆盖配置"
            ),
        ));
    }
    // 拿到新选择器立即落盘：重新挂载 webview 时 bridge_prelude 自动带上
    crate::web_sites::save_adapter_override(&site_id, field, &new_selector)?;
    Ok(serde_json::json!({
        "newSelector": new_selector,
        "oldSelector": old,
    }))
}

/// 导入副脑 JSON 扩展包：选择本地 .json，读取并宽松解析关键字段后返回给前端表单。
#[tauri::command]
pub async fn pick_brain_pack(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .add_filter("副脑扩展包", &["json"])
        .blocking_pick_file();
    let Some(p) = picked else { return Ok(None) };
    let path = p
        .into_path()
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let body = std::fs::read_to_string(&path).map_err(|e| {
        AppError::new("BRAIN_PACK_INVALID", "扩展包读取失败").with_detail(e.to_string())
    })?;
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| {
        AppError::new("BRAIN_PACK_INVALID", "扩展包不是合法 JSON").with_detail(e.to_string())
    })?;
    // 宽松取值：兼容 camelCase / snake_case
    let pick = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|k| v.get(*k).and_then(|x| x.as_str()).map(str::to_string))
    };
    let base_url = pick(&["baseUrl", "base_url"]);
    let model = pick(&["model"]);
    if base_url.as_deref().map(str::is_empty).unwrap_or(true)
        || model.as_deref().map(str::is_empty).unwrap_or(true)
    {
        return Err(AppError::new(
            "BRAIN_PACK_INVALID",
            "扩展包缺少必填字段 baseUrl / model",
        ));
    }
    Ok(Some(serde_json::json!({
        "baseUrl": base_url,
        "model": model,
        "apiKey": pick(&["apiKey", "api_key"]).unwrap_or_default(),
        "timeoutMs": v.get("timeoutMs").and_then(|x| x.as_u64()),
    })))
}

#[tauri::command]
pub fn get_brain_config() -> BrainConfig {
    brain::load_config()
}

#[tauri::command]
pub fn save_brain_config(config: BrainConfig) -> Result<BrainConfig, AppError> {
    brain::save_config(config)
}

/// 测试连通性：永远返回结果对象（失败时 ok=false + 原因），不向前端抛错。
#[tauri::command]
pub async fn test_brain_connection(config: BrainConfig) -> ConnectionOutcome {
    let mut cfg = config;
    cfg.timeout_ms = cfg.timeout_ms.clamp(1000, 120_000);
    brain::apply_active_provider(&mut cfg);
    brain::diag_test_request(&cfg);
    brain::test_connection(&cfg).await
}

/// 拉取激活/待填网关的模型列表（GET `{base_url}/models`）。
/// 不支持该接口时返回 ok=false 的温和提示，前端静默降级为手动填写。
#[tauri::command]
pub async fn fetch_gateway_models(base_url: String, api_key: String) -> brain::ModelsOutcome {
    brain::fetch_models(&base_url, &api_key).await
}

/// 报错清洗：永远返回兜底结果，不向前端抛错（辅助能力不能阻断主流程）。
#[tauri::command]
pub async fn squash_errors(raw: String) -> SquashOutcome {
    brain::squash_errors(&raw).await
}

/// Project RAG：副大脑按「目录树+签名」挑选与本需求相关的文件；永不抛错，失败返回空列表。
#[tauri::command]
pub async fn select_project_files(
    requirement: String,
    tree: String,
    candidates: Vec<String>,
) -> brain::SelectFilesOutcome {
    brain::select_project_files(&requirement, &tree, &candidates).await
}

/// 多智体辩论：编译失败时请审查员给出修改建议；永不抛错，usedBrain=false 即降级普通重试。
#[tauri::command]
pub async fn review_code(code: String, error: String) -> brain::ReviewOutcome {
    brain::review_code(&code, &error).await
}

/// V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 多角色自由讨论；
/// 永不抛错，usedBrain=false 即会议未开成（前端降级为普通重试）。
///
/// `project` / `round` 用于落盘归属：本命令是 `debate.jsonl` 的唯一写入方，
/// 前端不再重复落盘（曾因前后端双写导致同一条主席裁决出现两遍、且一条按项目筛不到）。
#[tauri::command]
pub async fn roundtable_convene(
    code: String,
    error: String,
    requirement: Option<String>,
    project: Option<String>,
    round: Option<u32>,
) -> roundtable::RoundtableReport {
    roundtable::convene_roundtable(
        &code,
        &error,
        requirement.as_deref().unwrap_or(""),
        project.as_deref().unwrap_or(""),
        round.unwrap_or(1),
    )
    .await
}

/// 任意议题圆桌：让模型/用户主动召集 5 角色讨论一个开放问题（方案选型、设计评审、取舍权衡）。
/// 与 `roundtable_convene` 共用两轮流程，但组卷只含「议题 + 背景材料」，不绑编译链路。
#[tauri::command]
pub async fn roundtable_topic(
    question: String,
    context: Option<String>,
    project: Option<String>,
    round: Option<u32>,
) -> roundtable::RoundtableReport {
    roundtable::convene_topic(
        &question,
        context.as_deref().unwrap_or(""),
        project.as_deref().unwrap_or(""),
        round.unwrap_or(1),
    )
    .await
}

/// AI 自动测试：编译成功后读取本地源码，让副大脑生成 stdin/stdout 测试用例。
/// 永不抛错：失败返回空 cases，前端跳过逻辑测试直接判定运行通过。
#[tauri::command]
pub async fn generate_test_cases(root: String, language: String) -> brain::TestCasesOutcome {
    let empty = |note: &str| brain::TestCasesOutcome {
        cases: Vec::new(),
        used_brain: false,
        note: Some(note.to_string()),
    };
    let root = match crate::security::validate_project_root(&root) {
        Ok(r) => r,
        Err(e) => return empty(&e.message),
    };
    let python = language.eq_ignore_ascii_case("python");
    let entry = root
        .join("src")
        .join(if python { "main.py" } else { "main.cpp" });
    let path = if entry.is_file() {
        entry
    } else {
        match crate::security::collect_sources(&root).into_iter().next() {
            Some(p) => p,
            None => return empty("本地无源码，无法生成测试用例"),
        }
    };
    let code = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) => return empty(&format!("读取源码失败：{e}")),
    };
    brain::generate_test_cases(&code, &language).await
}

/// API 兜底生成：网页路由全部失败时，用保存的 OpenAI 兼容配置直接生成代码。
/// `language` 由前端按当前技能传入（cpp / python / html）——H5 项目不能再用 C++ 提示词，
/// 否则儿童模式/大屏生成的 HTML 会被 extract_cpp 判成「没有找到 C++ 代码块」。
#[tauri::command]
pub async fn generate_via_api(
    requirement: String,
    language: Option<String>,
) -> Result<brain::ApiGenerateOutcome, AppError> {
    brain::generate_code(&requirement, language.as_deref()).await
}

/// Refiner 缝合：把网页 RPA 抓取的碎片代码（可能截断/未闭合）交给本地免 Key 免费网关
/// （127.0.0.1:8787，auto）缝合补全成完整可编译代码。永不抛错：失败返回 ok=false，
/// 调用方走「落盘原碎片 → 编译报错 → 打回重写」兜底。
#[tauri::command]
pub async fn refine_code(raw_code: String, language: Option<String>) -> brain::RefineOutcome {
    brain::refine_code(&raw_code, language.as_deref()).await
}

/// P1 工具循环：带 OpenAI function calling 的一轮副脑对话。
/// messages / tools 由前端 Agent Loop 维护，后端只做透传，不执行任何工具。
/// `role`：L6 编排的当前角色（chat / research / architect / ui / code / os）。
/// 只用来决定本机网关的档位（chat/research → fast，其余 auto），私有 Key 直连时完全无效。
#[tauri::command]
pub async fn chat_with_tools(
    messages: Vec<serde_json::Value>,
    tools: Vec<serde_json::Value>,
    max_tokens: Option<u32>,
    role: Option<String>,
) -> Result<brain::ToolChatOutcome, AppError> {
    brain::chat_with_tools(messages, tools, max_tokens.unwrap_or(8192), role.as_deref()).await
}

/// 语义召回：把一组文本批量嵌入成向量（复用 API 兜底通道的 baseUrl + Key，端点 /embeddings）。
/// 未配置嵌入模型 / 网络失败 / 响应异常一律返回 Err，前端降级回 BM25，绝不影响主流程。
#[tauri::command]
pub async fn embed_texts(texts: Vec<String>) -> Result<Vec<Vec<f32>>, AppError> {
    brain::embed_texts(texts).await
}

/// P1 工具循环 · 开发者模式：带 OpenAI function calling 的对话，走「开发者网关」配置
/// （顶层 baseUrl / model / apiKey，来源与 dev_generate_code 一致），不受 API 兜底开关限制。
/// messages / tools 由前端 Agent Loop 维护，后端只做透传，不执行任何工具。
#[tauri::command]
pub async fn dev_chat_with_tools(
    app: tauri::AppHandle,
    messages: Vec<serde_json::Value>,
    tools: Vec<serde_json::Value>,
    max_tokens: Option<u32>,
    model: Option<String>,
) -> Result<brain::ToolChatOutcome, AppError> {
    use tauri::Emitter;
    // 诊断：把本轮真实发给模型的 system / 各条 user 与返回摘要落盘，便于核对「模型到底收到了什么」。
    {
        use std::io::Write;
        let dir = crate::toolchain::manager::app_data_root().join("logs");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("dev-payload.log");
        let sys = messages
            .iter()
            .find(|m| m.get("role").and_then(|r| r.as_str()) == Some("system"))
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_str())
            .unwrap_or("");
        let users: Vec<&str> = messages
            .iter()
            .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
            .filter_map(|m| m.get("content").and_then(|c| c.as_str()))
            .collect();
        let cut = |s: &str, n: usize| s.chars().take(n).collect::<String>();
        let body = format!(
            "\n=== {:?} model={:?} ===\n[system {}字]\n{}\n[user 共{}条]\n{}\n",
            std::time::SystemTime::now(),
            model,
            sys.chars().count(),
            cut(sys, 3000),
            users.len(),
            users.iter().map(|u| format!("--- user ---\n{}", cut(u, 1500))).collect::<Vec<_>>().join("\n"),
        );
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = f.write_all(body.as_bytes());
        }
    }
    // 工具循环也走流式：模型的每一段输出实时回推到终端（dev-stream），
    // 前端早已监听该事件并合并成绿灯行，这里只需把 delta 发出去。
    let stream_handle = app.clone();
    // 账本口径：开发者模式每轮 IPC 都算一次真实模型调用（prompt 字节 → Token 估算）
    let prompt_bytes = serde_json::to_string(&messages)
        .map(|s| s.len())
        .unwrap_or(0);
    // 任务起点就开账：running 行不等模型返回（长任务期间账本不能是空的）
    brain::dev_open_task();
    let res = brain::chat_with_tools_dev(
        messages,
        tools,
        max_tokens.unwrap_or(8192),
        model.as_deref(),
        move |delta: &str, is_code: bool| {
            if delta.is_empty() {
                return;
            }
            let _ = stream_handle.emit(
                "dev-stream",
                serde_json::json!({ "text": delta, "code": is_code }),
            );
        },
    )
    .await;
    match &res {
        Ok(o) => {
            let out_bytes = o.content.len()
                + o.tool_calls
                    .iter()
                    .map(|c| c.arguments.len())
                    .sum::<usize>();
            brain::dev_note_round(prompt_bytes, out_bytes, o.ok);
            // 诊断：返回摘要（正文前 800 字 + 工具调用名），与上面的发送报文同文件对照。
            let dir = crate::toolchain::manager::app_data_root().join("logs");
            let path = dir.join("dev-payload.log");
            let tools: Vec<String> = o.tool_calls.iter().map(|c| c.name.clone()).collect();
            let body = format!(
                "[return] ok={} tools={:?} content={}字\n{}\n",
                o.ok,
                tools,
                o.content.chars().count(),
                o.content.chars().take(800).collect::<String>(),
            );
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                use std::io::Write;
                let _ = f.write_all(body.as_bytes());
            }
        }
        Err(_) => brain::dev_note_round(prompt_bytes, 0, false),
    }
    res
}

/// 🚀 开发者模式直连外脑网关：用顶层网关配置（Base URL / Model / Key）生成代码，
/// 不受「API 兜底」开关限制；按 skills 语言（cpp / python / html）提取代码块。
/// 以 `stream: true` 请求，增量通过 `dev-stream` 事件实时推送到开发者终端；
/// 主通道连接失败时自动降级，并通过 `dev-fallback` 事件通知前端打印黄字提示。
/// `stage`：分阶段路由标记（module=写码 / repair=修复轮），DSH 网关按此挑模型，外部网关忽略。
#[tauri::command]
pub async fn dev_generate_code(
    app: tauri::AppHandle,
    requirement: String,
    language: String,
    stage: Option<String>,
    model: Option<String>,
    persona: Option<String>,
) -> Result<brain::ApiGenerateOutcome, AppError> {
    use tauri::Emitter;
    let stream_handle = app.clone();
    let fallback_handle = app.clone();
    let warn_handle = app.clone();
    let mut on_warn = move |text: &str| {
        let _ = warn_handle.emit("dev-warn", serde_json::json!({ "text": text }));
    };
    let prompt_bytes = requirement.len();
    // 任务起点就开账：running 行不等模型返回（单发长生成期间账本不能是空的）
    brain::dev_open_task();
    let res = brain::generate_dev_code(
        &requirement,
        &language,
        stage.as_deref(),
        model.as_deref(),
        persona.as_deref(),
        move |delta: &str| {
            let _ = stream_handle.emit("dev-stream", serde_json::json!({ "text": delta }));
        },
        move |label: &str, code: &str, reason: &str| {
            let _ = fallback_handle.emit(
                "dev-fallback",
                serde_json::json!({ "label": label, "code": code, "reason": reason }),
            );
        },
        &mut on_warn,
    )
    .await;
    match &res {
        Ok(o) => {
            let out_bytes = o.code.len() + o.text.as_ref().map(|t| t.len()).unwrap_or(0);
            brain::dev_note_round(prompt_bytes, out_bytes, o.ok);
        }
        Err(_) => brain::dev_note_round(prompt_bytes, 0, false),
    }
    res
}

/// 自动路由：读取 model_stats.json 计算得分 → 选站点 → 可选由副大脑改写 Prompt。
#[tauri::command]
pub async fn route_prompt(
    state: tauri::State<'_, AppState>,
    requirement: String,
) -> Result<brain::RouteOutcome, AppError> {
    let targets = route_targets(&state);
    let ranked = model_stats::rank(&targets);
    Ok(brain::route_prompt(&requirement, &targets, &ranked).await)
}

/// 第三层：副脑意图路由。判断权交给副脑（强制 JSON），不可用时本地关键词兜底。永不抛错。
#[tauri::command]
pub async fn route_intent(requirement: String, context: Option<String>) -> brain::IntentOutcome {
    brain::route_intent(&requirement, context.as_deref()).await
}

/// 免 Key 免费池意图兜底（方案①）：副脑不可用/未命中语言时，免费池静默判断用户意图。
/// 零成本、免配置、永不抛错（失败静默回退本地关键词）。
#[tauri::command]
pub async fn free_pool_intent(
    requirement: String,
    context: Option<String>,
) -> brain::IntentOutcome {
    brain::free_pool_intent(&requirement, context.as_deref()).await
}

/// 路由候选站点：优先取 ROUTE_TARGET_IDS，配置缺失时退回全部站点。
fn route_targets(state: &AppState) -> Vec<(String, String, String)> {
    let mut list: Vec<(String, String, String)> = state
        .adapters
        .sites
        .iter()
        .filter(|s| brain::ROUTE_TARGET_IDS.contains(&s.id.as_str()))
        .map(|s| {
            // 把站点强项拼进描述，副大脑改写 Prompt 时才知道该站点擅长什么
            let strengths = if s.strengths.is_empty() {
                String::new()
            } else {
                format!("（强项：{}）", s.strengths.join("、"))
            };
            (
                s.id.clone(),
                s.name.clone(),
                format!("{}{}", s.description, strengths),
            )
        })
        .collect();
    if list.is_empty() {
        list = state
            .adapters
            .sites
            .iter()
            .map(|s| (s.id.clone(), s.name.clone(), s.description.clone()))
            .collect();
    }
    list
}

#[tauri::command]
pub fn get_model_stats() -> ModelStats {
    model_stats::load_stats()
}

/// 模型排名：与自动路由同一套评分与排序规则，供「交叉审查」挑选备选模型。
#[tauri::command]
pub fn get_model_rank(state: tauri::State<'_, AppState>) -> Vec<crate::model_stats::RankEntry> {
    model_stats::rank(&route_targets(&state))
}

/// 记录一次模型表现（success / fixed / compile_fail / probe_fail / timeout / latency）。
#[tauri::command]
pub fn record_model_stat(
    model: String,
    event: String,
    latency_ms: Option<f64>,
) -> Result<ModelStat, AppError> {
    model_stats::record(&model, &event, latency_ms)
}

#[tauri::command]
pub fn reset_model_stats() -> Result<super::build::SimpleOk, AppError> {
    model_stats::record_reset()?;
    Ok(super::build::SimpleOk { ok: true })
}

#[cfg(test)]
mod heal_guard_tests {
    use super::foreign_site_conflict;

    #[test]
    fn rejects_selector_from_other_site() {
        // 真机 04:39 现场：豆包自愈拿到的是千问的选择器
        assert_eq!(
            foreign_site_conflict("doubao", "#qianwen-main-area textarea"),
            Some("qianwen")
        );
        assert_eq!(
            foreign_site_conflict("tongyi", "div.doubao-editor"),
            Some("doubao")
        );
    }

    #[test]
    fn accepts_own_site_selector() {
        assert_eq!(
            foreign_site_conflict("tongyi", "#qianwen-main-area textarea"),
            None
        );
        assert_eq!(
            foreign_site_conflict("doubao", "div.tiptap.ProseMirror"),
            None
        );
        assert_eq!(
            foreign_site_conflict("deepseek", "textarea#chat-input"),
            None
        );
    }

    #[test]
    fn rejects_english_token_variants() {
        assert_eq!(
            foreign_site_conflict("doubao", "textarea#tongyi-input"),
            Some("qianwen")
        );
        assert_eq!(
            foreign_site_conflict("tongyi", "div.moonshot-reply"),
            Some("kimi")
        );
    }
}
