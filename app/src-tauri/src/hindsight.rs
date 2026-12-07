//! hindsight — Hindsight 蒸馏版四层记忆内核（V9.2，只蒸馏功能不引外部包）。
//!
//! 四层：world_fact（客观事实）/ experience（任务经历）/ observation（观测结论）
//! / mental_model（心智模型）。落地 `%APPDATA%/WebToExeLhm/memory/hindsight/`
//! 下五个 JSON 库，复用 memory.rs 的纯 JSON 存储口径，不引数据库依赖。
//!
//! 与原版 Hindsight 的差异（蒸馏取舍）：
//! - 砍掉重型知识图谱与长驻反思进程：reflect 为确定性聚合计票，任务收尾节流触发；
//! - 心智模型**只提案不自动生效**：`human_approved=false` 的模型不进召回，
//!   固化必须走 `hs_approve_model`（仅注册给前端，不进主脑 toolRegistry）；
//! - 每条记忆带置信度与证据链（evidence_ref / history），amend 保留旧值可溯源。
//!
//! 对接：experience 由 brain 账本落账时自动 retain；reflect 产出的 observation
//! 供 Reef Observe 样本池与 skill-rank 后续消费；recall_for_prompt 供主脑失败重试注入。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// 单库条数上限（与 memory.rs 同口径，防磁盘与 Prompt 膨胀）。
pub const CAP: usize = 500;
/// reflect 节流：距上次反思不足该秒数且新增经历不足阈值时跳过。
const REFLECT_GAP_SECS: u64 = 60;
const REFLECT_MIN_NEW: usize = 5;
/// 观测成立的最小支持数；心智模型提案的最小支持数与置信度门槛。
const OBS_MIN_SUPPORT: usize = 3;
const MODEL_MIN_SUPPORT: usize = 5;
const MODEL_MIN_CONF: f32 = 0.8;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn hs_dir() -> PathBuf {
    #[cfg(test)]
    {
        if let Some(p) = test_dir_override() {
            return p;
        }
    }
    crate::toolchain::manager::app_data_root()
        .join("memory")
        .join("hindsight")
}

#[cfg(test)]
thread_local! {
    static TEST_HS_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn test_dir_override() -> Option<PathBuf> {
    TEST_HS_DIR.with(|c| c.borrow().clone())
}

/// 单测隔离：把四层库指到临时目录，绝不写用户真实记忆（对齐 skills 测试隔离教训）。
#[cfg(test)]
pub fn set_test_dir(p: Option<PathBuf>) {
    TEST_HS_DIR.with(|c| *c.borrow_mut() = p);
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HsFact {
    pub id: String,
    pub project: String,
    pub content: String,
    pub confidence: f32,
    pub evidence_ref: String,
    pub ts: u64,
    pub invalidated: bool,
    pub history: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HsExperience {
    pub id: String,
    pub project: String,
    pub task_ref: String,
    /// 聚类标签：成功为 "ok"，失败为 stop_reason 截断；reflect 按 (project, tag) 聚票。
    pub tag: String,
    pub req: String,
    pub ok: bool,
    pub stop_reason: String,
    pub ts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HsObservation {
    pub id: String,
    pub project: String,
    pub tag: String,
    pub content: String,
    pub confidence: f32,
    pub support: usize,
    pub ok_ratio: f32,
    pub evidence_refs: Vec<String>,
    pub ts: u64,
    pub invalidated: bool,
    pub history: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HsModel {
    pub id: String,
    pub project: String,
    pub tag: String,
    pub content: String,
    pub confidence: f32,
    /// 铁律：未经人类批准永不进召回、永不注入 Prompt。
    pub human_approved: bool,
    pub ts: u64,
    pub invalidated: bool,
    pub history: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Meta {
    last_reflect_ts: u64,
    exp_at_last_reflect: usize,
}

/// 四层记忆聚合召回结果（原 hs_recall 命令的返回体）。IPC 入口已移除，
/// 现仅供测试与潜在内部复用，故 allow(dead_code)。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HsBundle {
    pub facts: Vec<HsFact>,
    pub experiences: Vec<HsExperience>,
    pub observations: Vec<HsObservation>,
    pub models: Vec<HsModel>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReflectReport {
    pub scanned: usize,
    pub new_observations: usize,
    pub new_model_candidates: usize,
}

fn load<T: serde::de::DeserializeOwned>(name: &str) -> Vec<T> {
    let Ok(raw) = std::fs::read_to_string(hs_dir().join(name)) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save<T: Serialize>(name: &str, items: &[T]) -> Result<(), AppError> {
    let dir = hs_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let raw = serde_json::to_string_pretty(items)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(dir.join(name), raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
}

fn load_meta() -> Meta {
    std::fs::read_to_string(hs_dir().join("meta.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<Meta>>(&raw).ok())
        .and_then(|v| v.into_iter().next())
        .unwrap_or_default()
}

fn save_meta(m: &Meta) -> Result<(), AppError> {
    save("meta.json", std::slice::from_ref(m))
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn clamp_conf(c: f32) -> f32 {
    c.clamp(0.0, 1.0)
}

/// 截断标签：失败 stop_reason 可能很长，聚类键只取前 40 字符。
pub fn tag_of(ok: bool, stop_reason: &str) -> String {
    if ok {
        "ok".to_string()
    } else {
        stop_reason.chars().take(40).collect()
    }
}

/// retain：写入一层记忆。kind = fact | experience | observation | model。
/// model 一律 human_approved=false（提案），observation 需自带支持数与证据。
pub fn hs_retain(
    kind: String,
    project: String,
    content: String,
    tag: String,
    confidence: Option<f32>,
    evidence_ref: Option<String>,
    task_ref: Option<String>,
    ok: Option<bool>,
    stop_reason: Option<String>,
) -> Result<String, AppError> {
    let id = new_id();
    let conf = clamp_conf(confidence.unwrap_or(0.5));
    let ev = evidence_ref.unwrap_or_default();
    let project = project.trim().to_string();
    let content = content.trim().to_string();
    if content.is_empty() {
        return Err(AppError::new("HS_EMPTY", "记忆内容不能为空"));
    }
    match kind.as_str() {
        "fact" => {
            let mut v = load::<HsFact>("facts.json");
            // 同项目同内容去重：刷新置信度与时间戳，旧值进 history 可溯源。
            if let Some(old) = v.iter_mut().find(|f| f.project == project && f.content == content) {
                old.history.push(old.content.clone());
                old.confidence = conf;
                old.evidence_ref = ev;
                old.ts = now_secs();
                old.invalidated = false;
                let oid = old.id.clone();
                save("facts.json", &v)?;
                return Ok(oid);
            }
            v.insert(
                0,
                HsFact { id: id.clone(), project, content, confidence: conf, evidence_ref: ev, ts: now_secs(), ..Default::default() },
            );
            v.truncate(CAP);
            save("facts.json", &v)?;
        }
        "experience" => {
            let mut v = load::<HsExperience>("experiences.json");
            v.insert(
                0,
                HsExperience {
                    id: id.clone(),
                    project,
                    task_ref: task_ref.unwrap_or_default(),
                    tag: if tag.is_empty() { tag_of(ok.unwrap_or(false), stop_reason.as_deref().unwrap_or("")) } else { tag },
                    req: content,
                    ok: ok.unwrap_or(false),
                    stop_reason: stop_reason.unwrap_or_default(),
                    ts: now_secs(),
                },
            );
            v.truncate(CAP);
            save("experiences.json", &v)?;
        }
        "observation" => {
            let mut v = load::<HsObservation>("observations.json");
            v.insert(
                0,
                HsObservation { id: id.clone(), project, tag, content, confidence: conf, support: 1, evidence_refs: vec![ev], ts: now_secs(), ..Default::default() },
            );
            v.truncate(CAP);
            save("observations.json", &v)?;
        }
        "model" => {
            let mut v = load::<HsModel>("models.json");
            v.insert(
                0,
                HsModel { id: id.clone(), project, tag, content, confidence: conf, human_approved: false, ts: now_secs(), ..Default::default() },
            );
            v.truncate(CAP);
            save("models.json", &v)?;
        }
        other => return Err(AppError::new("HS_KIND", format!("未知记忆层：{other}"))),
    }
    Ok(id)
}

/// recall：按项目/层/文本过滤召回。默认只回有效记忆；模型只回已人类批准的。
/// include_pending=true 仅供前端审批页查看提案，主脑链路禁止传 true。
/// 注：IPC 入口已移除（前端无记忆管理界面），保留函数体供测试覆盖，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_recall(
    project: Option<String>,
    kind: Option<String>,
    text: Option<String>,
    limit: Option<usize>,
    include_pending: Option<bool>,
) -> Result<HsBundle, AppError> {
    let lim = limit.unwrap_or(20).min(CAP);
    let pend = include_pending.unwrap_or(false);
    let proj = project.unwrap_or_default();
    let tokens = text.map(|t| feature_tokens(&t)).unwrap_or_default();
    let hit = |s: &str| -> bool {
        if tokens.is_empty() {
            return true;
        }
        let ot = feature_tokens(s);
        tokens.iter().any(|t| ot.contains(t))
    };
    let pmatch = |p: &str| proj.is_empty() || p == proj;
    let mut b = HsBundle::default();
    let k = kind.unwrap_or_default();
    if k.is_empty() || k == "fact" {
        b.facts = load::<HsFact>("facts.json").into_iter()
            .filter(|f| !f.invalidated && pmatch(&f.project) && hit(&f.content))
            .take(lim).collect();
    }
    if k.is_empty() || k == "experience" {
        b.experiences = load::<HsExperience>("experiences.json").into_iter()
            .filter(|e| pmatch(&e.project) && hit(&e.req))
            .take(lim).collect();
    }
    if k.is_empty() || k == "observation" {
        b.observations = load::<HsObservation>("observations.json").into_iter()
            .filter(|o| !o.invalidated && pmatch(&o.project) && hit(&o.content))
            .take(lim).collect();
    }
    if k.is_empty() || k == "model" {
        b.models = load::<HsModel>("models.json").into_iter()
            .filter(|m| !m.invalidated && pmatch(&m.project) && (pend || m.human_approved) && hit(&m.content))
            .take(lim).collect();
    }
    Ok(b)
}

/// 主脑注入专用召回：已批准模型 + 有效观测，按置信度排序取前 3，拼成 Prompt 前缀。
/// 无命中返回 None（不污染 Prompt）。
pub fn recall_for_prompt(text: &str, project: Option<&str>) -> Option<String> {
    let tokens = feature_tokens(text);
    if tokens.is_empty() {
        return None;
    }
    let proj = project.unwrap_or("");
    let pmatch = |p: &str| proj.is_empty() || p == proj;
    let overlap = |s: &str| -> usize {
        let ot = feature_tokens(s);
        tokens.iter().filter(|t| ot.contains(t)).count()
    };
    let mut picks: Vec<(f32, String)> = Vec::new();
    for m in load::<HsModel>("models.json") {
        if m.invalidated || !m.human_approved || !pmatch(&m.project) {
            continue;
        }
        let ov = overlap(&m.content);
        if ov > 0 {
            picks.push((m.confidence + 1.0, format!("[心智模型] {}", m.content)));
        }
    }
    for o in load::<HsObservation>("observations.json") {
        if o.invalidated || !pmatch(&o.project) {
            continue;
        }
        let ov = overlap(&o.content);
        if ov > 0 {
            picks.push((o.confidence, format!("[观测] {}", o.content)));
        }
    }
    if picks.is_empty() {
        return None;
    }
    picks.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let body: Vec<String> = picks.into_iter().take(3).map(|(_, s)| s).collect();
    Some(format!("【平台经验·历史沉淀】\n{}", body.join("\n")))
}

/// reflect：确定性聚票反思（无大模型参与，零配额开销）。
/// 按 (project, tag) 聚合经历：支持数达标产观测；高支持+高成功率产心智模型**提案**。
/// 同 (project, tag) 观测 upsert 刷新，不重复堆库。
/// 注：IPC 入口已移除，生产走 reflect_sync（on_task_end 调用），此包装仅供测试，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_reflect() -> Result<ReflectReport, AppError> {
    reflect_sync()
}

pub fn reflect_sync() -> Result<ReflectReport, AppError> {
    let exps = load::<HsExperience>("experiences.json");
    let mut report = ReflectReport { scanned: exps.len(), ..Default::default() };
    if exps.is_empty() {
        return Ok(report);
    }
    use std::collections::BTreeMap;
    let mut groups: BTreeMap<(String, String), Vec<&HsExperience>> = BTreeMap::new();
    for e in &exps {
        groups.entry((e.project.clone(), e.tag.clone())).or_default().push(e);
    }
    let mut obs = load::<HsObservation>("observations.json");
    let mut models = load::<HsModel>("models.json");
    for ((project, tag), list) in groups {
        let n = list.len();
        if n < OBS_MIN_SUPPORT {
            continue;
        }
        let okn = list.iter().filter(|e| e.ok).count();
        let ok_ratio = okn as f32 / n as f32;
        // 支持度置信：n/(n+1)，样本越多越可信；与成功率相乘得综合置信。
        let support_conf = n as f32 / (n + 1) as f32;
        let conf = clamp_conf(support_conf * (0.5 + 0.5 * ok_ratio));
        let mut reason_count: BTreeMap<&str, usize> = BTreeMap::new();
        for e in &list {
            if !e.ok && !e.stop_reason.is_empty() {
                *reason_count.entry(e.stop_reason.as_str()).or_default() += 1;
            }
        }
        let top_reason = reason_count.iter().max_by_key(|(_, c)| *c).map(|(r, _)| *r).unwrap_or("");
        let content = if tag == "ok" {
            format!("{project} 任务稳定成功范式：{n} 次成功（成功率 {:.0}%）", ok_ratio * 100.0)
        } else {
            format!(
                "{project} 反复踩坑「{tag}」：{n} 次中 {} 次失败（成功率 {:.0}%），常见终止：{top_reason}",
                n - okn,
                ok_ratio * 100.0
            )
        };
        let refs: Vec<String> = list.iter().take(8).map(|e| e.id.clone()).collect();
        if let Some(old) = obs.iter_mut().find(|o| o.project == project && o.tag == tag) {
            old.history.push(old.content.clone());
            old.content = content;
            old.confidence = conf;
            old.support = n;
            old.ok_ratio = ok_ratio;
            old.evidence_refs = refs;
            old.ts = now_secs();
            old.invalidated = false;
        } else {
            obs.insert(
                0,
                HsObservation {
                    id: new_id(), project: project.clone(), tag: tag.clone(), content,
                    confidence: conf, support: n, ok_ratio, evidence_refs: refs,
                    ts: now_secs(), ..Default::default()
                },
            );
            report.new_observations += 1;
        }
        // 心智模型提案：仅成功范式、支持数与置信双达标；绝不自动批准。
        if tag == "ok" && n >= MODEL_MIN_SUPPORT && conf >= MODEL_MIN_CONF {
            let exists = models.iter().any(|m| m.project == project && m.tag == tag && !m.invalidated);
            if !exists {
                models.insert(
                    0,
                    HsModel {
                        id: new_id(), project: project.clone(), tag: tag.clone(),
                        content: format!("{project} 稳定成功范式（{n} 次验证）：沿用已验证的任务拆解与编译门禁流程"),
                        confidence: conf, human_approved: false, ts: now_secs(), ..Default::default()
                    },
                );
                report.new_model_candidates += 1;
            }
        }
    }
    obs.truncate(CAP);
    models.truncate(CAP);
    save("observations.json", &obs)?;
    save("models.json", &models)?;
    let mut meta = load_meta();
    meta.last_reflect_ts = now_secs();
    meta.exp_at_last_reflect = exps.len();
    save_meta(&meta)?;
    Ok(report)
}

/// 任务收尾钩子（brain 账本落账后调用）：retain 经历 + 节流反思。
/// 反思丢后台线程，不占主脑异步 worker；写盘失败只记日志不阻断任务。
pub fn on_task_end(project: &str, req: &str, ok: bool, stop_reason: &str, task_ref: &str) {
    // 单测隔离闸：brain 等外部单测落账会走到这里，未设隔离目录时直接跳过，
    // 绝不写用户真实记忆库（对齐 skills 测试隔离教训）。
    #[cfg(test)]
    if test_dir_override().is_none() {
        return;
    }
    let tag = tag_of(ok, stop_reason);
    let _ = hs_retain(
        "experience".into(), project.into(), req.into(), tag, None, None,
        Some(task_ref.into()), Some(ok), Some(stop_reason.into()),
    );
    let meta = load_meta();
    let exps = load::<HsExperience>("experiences.json");
    let fresh = exps.len().saturating_sub(meta.exp_at_last_reflect);
    let due = now_secs().saturating_sub(meta.last_reflect_ts) >= REFLECT_GAP_SECS
        && fresh >= REFLECT_MIN_NEW;
    if due {
        std::thread::spawn(|| {
            let _ = reflect_sync();
        });
    }
}

/// amend：修正记忆内容，旧值进 history 保留证据链。
/// 注：IPC 入口已移除（前端无记忆管理界面），保留函数体供测试覆盖，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_amend(kind: String, id: String, new_content: String) -> Result<(), AppError> {
    let nc = new_content.trim().to_string();
    if nc.is_empty() {
        return Err(AppError::new("HS_EMPTY", "修正内容不能为空"));
    }
    match kind.as_str() {
        "fact" => {
            let mut v = load::<HsFact>("facts.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.history.push(it.content.clone());
            it.content = nc;
            it.ts = now_secs();
            save("facts.json", &v)
        }
        "observation" => {
            let mut v = load::<HsObservation>("observations.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.history.push(it.content.clone());
            it.content = nc;
            it.ts = now_secs();
            save("observations.json", &v)
        }
        "model" => {
            let mut v = load::<HsModel>("models.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.history.push(it.content.clone());
            it.content = nc;
            // 修正后批准失效：内容变了必须重新人类审批。
            it.human_approved = false;
            it.ts = now_secs();
            save("models.json", &v)
        }
        other => Err(AppError::new("HS_KIND", format!("该层不支持 amend：{other}"))),
    }
}

/// invalidate：标记失效（软删除，保留审计），召回立即不可见。
/// 注：IPC 入口已移除（前端无记忆管理界面），保留函数体供测试覆盖，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_invalidate(kind: String, id: String) -> Result<(), AppError> {
    match kind.as_str() {
        "fact" => {
            let mut v = load::<HsFact>("facts.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.invalidated = true;
            save("facts.json", &v)
        }
        "observation" => {
            let mut v = load::<HsObservation>("observations.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.invalidated = true;
            save("observations.json", &v)
        }
        "model" => {
            let mut v = load::<HsModel>("models.json");
            let it = v.iter_mut().find(|f| f.id == id).ok_or_else(|| AppError::new("HS_MISSING", "记忆不存在"))?;
            it.invalidated = true;
            save("models.json", &v)
        }
        other => Err(AppError::new("HS_KIND", format!("该层不支持 invalidate：{other}"))),
    }
}

/// 待审批心智模型列表（前端审批页用）。
/// 注：IPC 入口已移除（前端无记忆管理界面），保留函数体供测试覆盖，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_pending_models() -> Result<Vec<HsModel>, AppError> {
    Ok(load::<HsModel>("models.json").into_iter().filter(|m| !m.invalidated && !m.human_approved).collect())
}

/// 人类批准心智模型固化。**仅注册给前端审批入口，不进主脑 toolRegistry**
/// （对齐 evolve_approve_apply 的口径：AI 无法自批自己的信念）。
/// 注：IPC 入口已移除，保留函数体供测试覆盖，故 allow(dead_code)。
#[allow(dead_code)]
pub fn hs_approve_model(id: String) -> Result<(), AppError> {
    let mut v = load::<HsModel>("models.json");
    let it = v.iter_mut().find(|m| m.id == id).ok_or_else(|| AppError::new("HS_MISSING", "模型不存在"))?;
    if it.invalidated {
        return Err(AppError::new("HS_INVALID", "已失效模型不可批准"));
    }
    it.human_approved = true;
    it.ts = now_secs();
    save("models.json", &v)
}

/// 简易特征词（小写字母数字串或中文连续串，长度>=2），供召回 overlap 复用。
fn feature_tokens(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        let keep = ch.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if keep {
            if ch.is_ascii() {
                cur.push(ch.to_ascii_lowercase());
            } else {
                cur.push(ch);
            }
        } else {
            if cur.chars().count() >= 2 {
                out.push(cur.clone());
            }
            cur.clear();
        }
    }
    if cur.chars().count() >= 2 {
        out.push(cur);
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn isolate(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("wte-hs-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        set_test_dir(Some(p.clone()));
        p
    }

    fn retain_exp(project: &str, tag: &str, ok: bool, reason: &str) -> String {
        hs_retain(
            "experience".into(), project.into(), format!("req-{tag}"), tag.into(), None, None,
            Some("task-1".into()), Some(ok), Some(reason.into()),
        ).unwrap()
    }

    #[test]
    fn retain_fact_dedup_keeps_history() {
        let _p = isolate("dedup");
        let id1 = hs_retain("fact".into(), "p".into(), "opencv 装在 D 盘".into(), String::new(), Some(0.6), Some("ev1".into()), None, None, None).unwrap();
        let id2 = hs_retain("fact".into(), "p".into(), "opencv 装在 D 盘".into(), String::new(), Some(0.9), Some("ev2".into()), None, None, None).unwrap();
        assert_eq!(id1, id2);
        let v = load::<HsFact>("facts.json");
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].confidence, 0.9);
        assert_eq!(v[0].history.len(), 1);
        set_test_dir(None);
    }

    #[test]
    fn recall_hides_invalidated_and_unapproved() {
        let _p = isolate("gate");
        let fid = hs_retain("fact".into(), "p".into(), "fact a".into(), String::new(), None, None, None, None, None).unwrap();
        let mid = hs_retain("model".into(), "p".into(), "model a".into(), "ok".into(), Some(0.9), None, None, None, None).unwrap();
        let b = hs_recall(None, None, None, None, None).unwrap();
        assert_eq!(b.facts.len(), 1);
        assert!(b.models.is_empty(), "未批准模型不得进默认召回");
        let pend = hs_recall(None, Some("model".into()), None, None, Some(true)).unwrap();
        assert_eq!(pend.models.len(), 1);
        hs_invalidate("fact".into(), fid).unwrap();
        let b2 = hs_recall(None, None, None, None, None).unwrap();
        assert!(b2.facts.is_empty());
        hs_approve_model(mid).unwrap();
        let b3 = hs_recall(None, Some("model".into()), None, None, None).unwrap();
        assert_eq!(b3.models.len(), 1);
        set_test_dir(None);
    }

    #[test]
    fn reflect_clusters_and_proposes_unapproved_model() {
        let _p = isolate("reflect");
        for _ in 0..6 {
            retain_exp("p", "ok", true, "");
        }
        for _ in 0..3 {
            retain_exp("p", "GUARDIAN_TRIPPED", false, "GUARDIAN_TRIPPED");
        }
        let r = hs_reflect().unwrap();
        assert_eq!(r.scanned, 9);
        assert_eq!(r.new_observations, 2);
        assert_eq!(r.new_model_candidates, 1, "6 次成功且置信达标应产提案");
        let obs = load::<HsObservation>("observations.json");
        let fail = obs.iter().find(|o| o.tag == "GUARDIAN_TRIPPED").unwrap();
        assert_eq!(fail.support, 3);
        assert!(fail.content.contains("GUARDIAN_TRIPPED"));
        let models = load::<HsModel>("models.json");
        assert!(!models[0].human_approved, "提案绝不自动批准");
        // 未批准前 Prompt 召回看不到模型
        assert!(recall_for_prompt("稳定成功范式 编译门禁", Some("p")).map(|s| !s.contains("[心智模型]")).unwrap_or(true));
        hs_approve_model(models[0].id.clone()).unwrap();
        let prompt = recall_for_prompt("稳定成功范式 编译门禁", Some("p")).unwrap();
        assert!(prompt.contains("[心智模型]"));
        set_test_dir(None);
    }

    #[test]
    fn amend_model_revokes_approval_and_keeps_history() {
        let _p = isolate("amend");
        let mid = hs_retain("model".into(), "p".into(), "old belief".into(), "ok".into(), Some(0.9), None, None, None, None).unwrap();
        hs_approve_model(mid.clone()).unwrap();
        hs_amend("model".into(), mid.clone(), "new belief".into()).unwrap();
        let v = load::<HsModel>("models.json");
        assert!(!v[0].human_approved, "修正后必须重新审批");
        assert_eq!(v[0].history, vec!["old belief".to_string()]);
        set_test_dir(None);
    }

    #[test]
    fn reflect_below_support_makes_no_observation() {
        let _p = isolate("support");
        retain_exp("p", "ok", true, "");
        retain_exp("p", "ok", true, "");
        let r = hs_reflect().unwrap();
        assert_eq!(r.new_observations, 0);
        set_test_dir(None);
    }

    #[test]
    fn on_task_end_retains_experience_without_blocking() {
        let _p = isolate("hook");
        on_task_end("p", "做个计算器", false, "COMPILE_FAIL", "t-9");
        let v = load::<HsExperience>("experiences.json");
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].tag, "COMPILE_FAIL");
        assert_eq!(v[0].task_ref, "t-9");
        set_test_dir(None);
    }
}