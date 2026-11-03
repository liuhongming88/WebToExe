//! 副大脑与模型战绩相关命令：配置读写、报错清洗、连通性测试、自动路由与战绩记录。

use crate::brain::{self, BrainConfig, ConnectionOutcome, SquashOutcome};
use crate::error::AppError;
use crate::model_stats::{self, ModelStat, ModelStats};
use crate::AppState;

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
    cfg.timeout_ms = cfg.timeout_ms.clamp(1000, 15000);
    brain::diag_test_request(&cfg);
    brain::test_connection(&cfg).await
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
    let entry = root.join("src").join(if python { "main.py" } else { "main.cpp" });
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

/// API 兜底生成：网页路由全部失败时，用保存的 OpenAI 兼容配置直接生成 C++ 代码。
#[tauri::command]
pub async fn generate_via_api(requirement: String) -> Result<brain::ApiGenerateOutcome, AppError> {
    brain::generate_code(&requirement).await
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
            (s.id.clone(), s.name.clone(), format!("{}{}", s.description, strengths))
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
