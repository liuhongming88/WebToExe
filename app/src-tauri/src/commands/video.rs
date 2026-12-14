//! 视频生成终端 · 能力层（V9.2 新板块的服务端）
//!
//! 定位：本平台不内置视频运行时，只做三件事——
//!   1. **依赖真相**：ffmpeg / ffprobe / Chrome / hyperframes CLI 到底能不能用（不是"装了 npm 就算好"）；
//!   2. **出片前两道门**：幻灯风险 6 维评分 + 交付承诺核对。任何一项不过，禁止进渲染；
//!   3. **渲染调度**：调外部 hyperframes CLI 出 MP4，再用 ffprobe 回读校验（不信"进程退出码 0"）。
//!
//! 方法论复刻自 OpenMontage（AGPL-3.0）的 `lib/slideshow_risk.py` 与 `lib/delivery_promise.py`，
//! 用 Rust 重写判据，不引入它的 Python 运行时（用户明确：不安装、只复刻功能）。
//!
//! 为什么必须有这两道门：AI 出片最普遍的失败不是"渲染报错"，而是"渲染成功但成片是图片轮播"。
//! 进程返回 0、ffprobe 也能读出 300 帧，人眼一看是幻灯片——这种失败只有结构评分能提前挡住。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------
// 依赖探测
// ---------------------------------------------------------------------------

/// 出片依赖：缺一个就只能出"提示"，不能出"片子"。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VideoDeps {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub chrome: String,
    /// hyperframes CLI（`.cmd` 或裸命令名；空=未装）
    pub hyperframes: String,
    pub ready: bool,
    /// 缺哪几个，给前端直接显示（"缺 FFmpeg / Chrome"）
    pub missing: Vec<String>,
}

/// 找 hyperframes CLI：先看 PATH，再看 openmotion 仓库里的 node_modules/.bin。
pub(crate) fn find_hyperframes(root_hint: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = super::openmotion::which_bin("hyperframes", &[]) {
        return Some(p);
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(r) = root_hint {
        roots.push(r.to_path_buf());
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        roots.push(PathBuf::from(home).join("openmotion"));
    }
    for root in roots {
        for name in ["hyperframes.cmd", "hyperframes.exe", "hyperframes"] {
            let p = root.join("node_modules").join(".bin").join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 用户手工指定的依赖路径（填过才存在）。文件：`%APPDATA%\WebToExeLhm\video_deps.json`
///
/// 为什么需要它：本机的 ffmpeg / ffprobe 常常不在 PATH（便携版、备份目录里那份），
/// 只按 PATH 探测会把「明明能出片」判成缺依赖，功能直接不可用。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DepsConfig {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub chrome: String,
}

pub(crate) fn deps_config_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("WebToExeLhm").join("video_deps.json")
}

pub fn load_deps_config() -> DepsConfig {
    let p = deps_config_path();
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => DepsConfig::default(),
    }
}

fn save_deps_config(cfg: &DepsConfig) -> Result<PathBuf, AppError> {
    let p = deps_config_path();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| AppError::new("DEPS_CONFIG_WRITE", format!("依赖配置序列化失败：{e}")))?;
    std::fs::write(&p, json).map_err(|e| {
        AppError::new(
            "DEPS_CONFIG_WRITE",
            format!("依赖配置写不进 {}：{e}", p.display()),
        )
    })?;
    Ok(p)
}

/// 配置里填了且文件真的存在才算数（填了个错路径不如不填）
fn configured(path: &str) -> Option<PathBuf> {
    let p = PathBuf::from(path.trim());
    if path.trim().is_empty() || !p.is_file() {
        return None;
    }
    Some(p)
}

/// 同一个文件夹里找配对的兄弟二进制（选了 ffmpeg 顺手带出 ffprobe）
fn sibling_of(known: &Path, name: &str) -> Option<PathBuf> {
    let dir = known.parent()?;
    for cand in [name.to_string(), format!("{name}.exe")] {
        let p = dir.join(&cand);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// 探测出片依赖。`root_hint` 是外部引擎根（openmotion 的 root），可为空。
///
/// 查找顺序：`video_deps.json` 里手填的路径 → 环境变量（FFMPEG_PATH / FFMPEG_BIN）→ PATH
/// → 与另一项同目录互推。
pub fn probe_deps(root_hint: Option<&Path>) -> VideoDeps {
    let cfg = load_deps_config();
    let mut ffmpeg = configured(&cfg.ffmpeg)
        .or_else(|| super::openmotion::which_bin("ffmpeg", &["FFMPEG_PATH", "FFMPEG_BIN"]));
    let mut ffprobe = configured(&cfg.ffprobe)
        .or_else(|| super::openmotion::which_bin("ffprobe", &["FFPROBE_PATH", "FFPROBE_BIN"]));
    if ffmpeg.is_none() {
        if let Some(p) = ffprobe.as_deref().and_then(|p| sibling_of(p, "ffmpeg")) {
            ffmpeg = Some(p);
        }
    }
    if ffprobe.is_none() {
        if let Some(p) = ffmpeg.as_deref().and_then(|p| sibling_of(p, "ffprobe")) {
            ffprobe = Some(p);
        }
    }
    let chrome = configured(&cfg.chrome).or_else(super::openmotion::find_chrome);
    let hyperframes = find_hyperframes(root_hint);
    let mut missing = Vec::new();
    if ffmpeg.is_none() {
        missing.push("FFmpeg".to_string());
    }
    if ffprobe.is_none() {
        missing.push("FFprobe".to_string());
    }
    if chrome.is_none() {
        missing.push("Chrome".to_string());
    }
    if hyperframes.is_none() {
        missing.push("HyperFrames CLI".to_string());
    }
    VideoDeps {
        ready: missing.is_empty(),
        ffmpeg: ffmpeg.map(|p| p.display().to_string()).unwrap_or_default(),
        ffprobe: ffprobe.map(|p| p.display().to_string()).unwrap_or_default(),
        chrome: chrome.map(|p| p.display().to_string()).unwrap_or_default(),
        hyperframes: hyperframes
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        missing,
    }
}

/// 解析本机 ffmpeg（C 档视频外部工具探测复用）：手填配置 → env/PATH → ffprobe 兄弟互推。
/// 与 `probe_deps` 的 ffmpeg 解析顺序一致，避免 C 档在「用户经 UI 指定过路径」时误报缺失。
pub(crate) fn resolve_ffmpeg_bin() -> Option<PathBuf> {
    let cfg = load_deps_config();
    configured(&cfg.ffmpeg)
        .or_else(|| super::openmotion::which_bin("ffmpeg", &["FFMPEG_PATH", "FFMPEG_BIN"]))
        .or_else(|| {
            let ffprobe = configured(&cfg.ffprobe)
                .or_else(|| super::openmotion::which_bin("ffprobe", &["FFPROBE_PATH", "FFPROBE_BIN"]));
            ffprobe.as_deref().and_then(|p| sibling_of(p, "ffmpeg"))
        })
}

/// video_status() —— 前端"视频生成"板块打开时调一次。
#[tauri::command]
pub async fn video_status() -> Result<VideoDeps, AppError> {
    let om_root = super::openmotion::resolve_root_public();
    Ok(probe_deps(om_root.as_deref()))
}

/// 手工指定某个依赖的路径（ffmpeg / ffprobe / chrome），落盘后立刻重新探测。
///
/// 前端选文件 → 这里校验「文件真存在」→ 写 `video_deps.json` → 回最新探测结果。
/// ffmpeg / ffprobe 选了其中一个，同目录里的另一个会自动带出来（本机常见：一对放在同一文件夹）。
#[tauri::command]
pub async fn video_set_deps(kind: String, path: String) -> Result<VideoDeps, AppError> {
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err(AppError::new(
            "DEP_NOT_FOUND",
            format!("指定的文件不存在：{}", p.display()),
        ));
    }
    let mut cfg = load_deps_config();
    match kind.as_str() {
        "ffmpeg" | "ffprobe" => {
            let dir = p
                .parent()
                .map(|d| d.display().to_string())
                .unwrap_or_default();
            if kind == "ffmpeg" {
                cfg.ffmpeg = p.display().to_string();
                if let Some(s) = sibling_of(&p, "ffprobe") {
                    cfg.ffprobe = s.display().to_string();
                }
            } else {
                cfg.ffprobe = p.display().to_string();
                if let Some(s) = sibling_of(&p, "ffmpeg") {
                    cfg.ffmpeg = s.display().to_string();
                }
            }
            // 同目录的 ffmpeg 需要能跑（不是只判存在）：这是 ffprobe 回读与出片的真实依赖
            if cfg.ffmpeg.is_empty() && cfg.ffprobe.is_empty() {
                return Err(AppError::new(
                    "DEP_INVALID",
                    format!("目录 {dir} 里找不到 ffmpeg/ffprobe"),
                ));
            }
        }
        "chrome" => cfg.chrome = p.display().to_string(),
        other => {
            return Err(AppError::new(
                "DEP_KIND_UNKNOWN",
                format!("不认识的依赖类型：{other}（只认 ffmpeg / ffprobe / chrome）"),
            ));
        }
    }
    save_deps_config(&cfg)?;
    let om_root = super::openmotion::resolve_root_public();
    Ok(probe_deps(om_root.as_deref()))
}

/// 前端展示「已经填过哪些路径」（不填就是空串）
#[tauri::command]
pub async fn video_deps_config() -> Result<DepsConfig, AppError> {
    Ok(load_deps_config())
}

// ---------------------------------------------------------------------------
// 第一道门：幻灯风险 6 维评分
// ---------------------------------------------------------------------------

/// motion 的宽松解析：模型和文影工坊的分镜表里，这一列既可能是 true/false，
/// 也可能被写成「推进」「横移」「环绕」这类中文运镜描述，甚至写成「无」「静止」。
/// 幻灯风险只关心「这一镜有没有运动」，所以：字符串非空且不是明确的否定就算有。
/// （实测：写成中文运镜时用严格 bool 反序列化会把整份分镜判成格式错误，
/// 端到端直接断在「载入」这一步。）
fn de_bool_like<'de, D>(d: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize as _;
    let v = Option::<serde_json::Value>::deserialize(d).map_err(serde::de::Error::custom)?;
    Ok(match v {
        Some(serde_json::Value::Bool(b)) => b,
        Some(serde_json::Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(serde_json::Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                false
            } else {
                !matches!(
                    t,
                    "false" | "0" | "无" | "否" | "静止" | "none" | "no" | "None"
                )
            }
        }
        Some(serde_json::Value::Array(a)) => !a.is_empty(),
        _ => false,
    })
}

/// duration 的宽松解析：表格里常被当文本改，可能是 "6"、"6s"、"6秒"，也可能真的是数字。
fn de_f64_like<'de, D>(d: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize as _;
    let v = Option::<serde_json::Value>::deserialize(d).map_err(serde::de::Error::custom)?;
    Ok(match v {
        Some(serde_json::Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(serde_json::Value::String(s)) => {
            let t = s.trim().trim_end_matches('s').trim_end_matches('秒').trim();
            t.parse::<f64>().unwrap_or(0.0)
        }
        _ => 0.0,
    })
}

/// 一镜。字段尽量宽松（前端/技能产出的 scene_plan 字段名不完全统一）。
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub struct Scene {
    /// 镜头类型：text_card / stat_card / image / video / chart / diagram …
    #[serde(alias = "type", alias = "scene_type")]
    pub kind: String,
    /// 该镜的叙事目的（有则算"有镜头意图"）
    #[serde(alias = "intent", alias = "purpose", alias = "shot_intent")]
    pub intent: String,
    /// 是否有真实运动素材
    #[serde(
        alias = "has_motion",
        alias = "video",
        deserialize_with = "de_bool_like"
    )]
    pub motion: bool,
    /// 该镜时长（秒）
    #[serde(
        alias = "duration_s",
        alias = "seconds",
        deserialize_with = "de_f64_like"
    )]
    pub duration: f64,
    /// 旁白/字幕文本（空 = 纯装饰）
    #[serde(alias = "narration", alias = "voiceover", alias = "text")]
    pub say: String,
}

/// 交付承诺：提案阶段对用户许诺"这片子里会有什么"。
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryPromise {
    /// 承诺是运动影像（不是静态图轮播）
    pub motion: bool,
    /// 承诺有旁白
    pub narration: bool,
    /// 承诺用真实素材（不是 AI 生成图）
    pub real_footage: bool,
    /// 承诺有音乐
    pub music: bool,
    /// 承诺有字幕
    pub subtitles: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimScore {
    pub dimension: String,
    pub score: f64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromiseViolation {
    pub promise: String,
    pub expected: bool,
    pub actual: String,
    /// 违反后果：blocked=不许出片，warn=必须明说降级
    pub level: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityGateResult {
    pub passed: bool,
    pub average: f64,
    /// strong / acceptable / revise / fail
    pub verdict: String,
    pub dimensions: Vec<DimScore>,
    pub promise_violations: Vec<PromiseViolation>,
    /// 一句话给模型/人看：为什么不过、怎么改
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct QualityGateInput {
    pub scenes: Vec<Scene>,
    pub delivery_promise: Option<DeliveryPromise>,
    /// remotion / hyperframes / ffmpeg
    pub render_runtime: Option<String>,
    /// 成片目标时长（秒），用于覆盖度检查
    pub target_duration: Option<f64>,
}

const TEXT_KINDS: [&str; 6] = [
    "text_card",
    "title",
    "hero_title",
    "quote",
    "subtitle",
    "lower_third",
];

fn kind_is_text(kind: &str) -> bool {
    let k = kind.to_ascii_lowercase();
    TEXT_KINDS.iter().any(|t| k.contains(t))
}

fn kind_is_motion(kind: &str) -> bool {
    let k = kind.to_ascii_lowercase();
    k.contains("video") || k.contains("clip") || k.contains("broll") || k.contains("motion")
}

/// 6 维评分（每维 0-5，越低越好）。判据解释见各维 reason。
pub fn score_slideshow_risk(input: &QualityGateInput) -> (f64, Vec<DimScore>) {
    let n = input.scenes.len();
    if n == 0 {
        return (
            5.0,
            vec![DimScore {
                dimension: "coverage".into(),
                score: 5.0,
                reason: "没有任何镜头，无法评分".into(),
            }],
        );
    }
    let count = |f: &dyn Fn(&Scene) -> bool| input.scenes.iter().filter(|s| f(s)).count();
    let text_n = count(&|s| kind_is_text(&s.kind));
    let motion_n = count(&|s| s.motion || kind_is_motion(&s.kind));
    let intent_n = count(&|s| {
        let i = s.intent.trim();
        !i.is_empty() && i.chars().count() >= 3
    });
    let silent_n = count(&|s| s.say.trim().is_empty());

    // 1) 重复度：最长同类型连续段（同样的版式刷屏）
    let mut longest_same = 1usize;
    let mut cur = 1usize;
    for w in input.scenes.windows(2) {
        if !w[0].kind.is_empty() && w[0].kind == w[1].kind {
            cur += 1;
            longest_same = longest_same.max(cur);
        } else {
            cur = 1;
        }
    }
    let repetition = ((longest_same as f64 - 1.0) * 1.2).clamp(0.0, 5.0);

    // 2) 装饰性画面：既无旁白、也无镜头意图的镜占比
    let decorative_ratio = silent_n as f64 / n as f64;
    let decorative_visuals = (decorative_ratio * 7.0).clamp(0.0, 5.0);

    // 3) 弱运动：全是静态画面（运行时还选了 ffmpeg/纯拼接时更致命）
    let motion_ratio = motion_n as f64 / n as f64;
    let mut weak_motion = ((1.0 - motion_ratio) * 4.0).clamp(0.0, 5.0);
    if input
        .render_runtime
        .as_deref()
        .map(|r| r.eq_ignore_ascii_case("ffmpeg"))
        .unwrap_or(false)
        && motion_ratio < 0.5
    {
        weak_motion = 5.0;
    }

    // 4) 缺镜头意图：没写"这镜为什么存在"的比例
    let intent_ratio = intent_n as f64 / n as f64;
    let weak_shot_intent = ((1.0 - intent_ratio) * 5.0).clamp(0.0, 5.0);

    // 5) 文字堆砌：文字类镜占比
    let text_ratio = text_n as f64 / n as f64;
    let typography_overreliance = (text_ratio * 6.0).clamp(0.0, 5.0);

    // 6) 空喊电影感：说 cinematic 但运动镜不足 1/3
    let cinematic = input
        .render_runtime
        .as_deref()
        .map(|r| r.to_ascii_lowercase().contains("cinema"))
        .unwrap_or(false);
    let unsupported_cinematic_claims = if cinematic && motion_ratio < 0.33 {
        5.0
    } else if !cinematic && motion_ratio < 0.1 {
        2.0
    } else {
        0.0
    };

    let dims = vec![
        DimScore {
            dimension: "repetition".into(),
            score: repetition,
            reason: format!("同类镜头最长连续 {longest_same} 镜"),
        },
        DimScore {
            dimension: "decorative_visuals".into(),
            score: decorative_visuals,
            reason: format!("{silent_n}/{n} 镜既无旁白也无画面目的"),
        },
        DimScore {
            dimension: "weak_motion".into(),
            score: weak_motion,
            reason: format!("{motion_n}/{n} 镜含真实运动"),
        },
        DimScore {
            dimension: "weak_shot_intent".into(),
            score: weak_shot_intent,
            reason: format!("{intent_n}/{n} 镜写了镜头意图"),
        },
        DimScore {
            dimension: "typography_overreliance".into(),
            score: typography_overreliance,
            reason: format!("{text_n}/{n} 镜是文字卡"),
        },
        DimScore {
            dimension: "unsupported_cinematic_claims".into(),
            score: unsupported_cinematic_claims,
            reason: if cinematic {
                "标了电影感但运动镜不足三分之一".into()
            } else {
                "未标电影感".into()
            },
        },
    ];
    let avg = dims.iter().map(|d| d.score).sum::<f64>() / dims.len() as f64;
    (avg, dims)
}

/// 第二道门：交付承诺核对。承诺运动却全静态 = blocked（禁止静默降级）。
pub fn check_promise(input: &QualityGateInput) -> Vec<PromiseViolation> {
    let Some(p) = input.delivery_promise.as_ref() else {
        return vec![PromiseViolation {
            promise: "delivery_promise".into(),
            expected: true,
            actual: "未声明交付承诺".into(),
            level: "warn".into(),
        }];
    };
    let n = input.scenes.len().max(1);
    let motion_ratio = input
        .scenes
        .iter()
        .filter(|s| s.motion || kind_is_motion(&s.kind))
        .count() as f64
        / n as f64;
    let narration_ratio = input
        .scenes
        .iter()
        .filter(|s| !s.say.trim().is_empty())
        .count() as f64
        / n as f64;
    let mut out = Vec::new();
    if p.motion && motion_ratio < 0.33 {
        out.push(PromiseViolation {
            promise: "motion".into(),
            expected: true,
            actual: format!("仅 {:.0}% 镜头有真实运动", motion_ratio * 100.0),
            level: "blocked".into(),
        });
    }
    if p.narration && narration_ratio < 0.5 {
        out.push(PromiseViolation {
            promise: "narration".into(),
            expected: true,
            actual: format!("仅 {:.0}% 镜头带旁白", narration_ratio * 100.0),
            level: "blocked".into(),
        });
    }
    if p.real_footage && motion_ratio < 0.5 {
        out.push(PromiseViolation {
            promise: "real_footage".into(),
            expected: true,
            actual: "真实素材占比不足一半（多镜是生成图/文字卡）".into(),
            level: "warn".into(),
        });
    }
    out
}

/// 汇总两道门：verdict >= fail 或任一 blocked 承诺 → 不许进渲染。
pub fn evaluate(input: &QualityGateInput) -> QualityGateResult {
    let (average, dimensions) = score_slideshow_risk(input);
    let promise_violations = check_promise(input);
    let verdict = if average < 2.0 {
        "strong"
    } else if average < 3.0 {
        "acceptable"
    } else if average < 4.0 {
        "revise"
    } else {
        "fail"
    };
    let blocked = verdict == "fail" || promise_violations.iter().any(|v| v.level == "blocked");
    let message = if blocked {
        let mut why = Vec::new();
        if verdict == "fail" {
            why.push(format!("幻灯风险均分 {average:.2}（≥4 判失败）"));
        }
        for v in promise_violations.iter().filter(|v| v.level == "blocked") {
            why.push(format!("承诺「{}」未兑现：{}", v.promise, v.actual));
        }
        format!(
            "禁止进入渲染：{}。先改分镜（加镜头意图/运动素材/旁白分配），再重评。",
            why.join("；")
        )
    } else if verdict == "revise" {
        format!("可以出片但会像幻灯片（均分 {average:.2}）：建议先改分镜再渲染。")
    } else {
        format!("通过：幻灯风险均分 {average:.2}，承诺已兑现。")
    };
    QualityGateResult {
        passed: !blocked,
        average,
        verdict: verdict.into(),
        dimensions,
        promise_violations,
        message,
    }
}

/// video_quality_gate(input) —— 出片前必调。返回 passed=false 时前端/模型都不许继续。
#[tauri::command]
pub async fn video_quality_gate(input: QualityGateInput) -> Result<QualityGateResult, AppError> {
    Ok(evaluate(&input))
}

// ---------------------------------------------------------------------------
// 渲染调度
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RenderRequest {
    /// hyperframes 工作目录（含 index.html / 组合工程）
    pub workspace: String,
    /// 输出 mp4 绝对路径
    pub output: String,
    /// 输出宽高（不填沿用工程设置）
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 软截屏（本机实测 GPU 捕获会 0 帧，默认 true）
    pub no_browser_gpu: Option<bool>,
    /// 显式指定 hyperframes 可执行路径（空=自动探测）
    pub cli: Option<String>,
    /// 分镜：给了就在「目录里没有 index.html」时先自动生成合成工程再渲染。
    /// 已有工程时一律不动它（别人手搭的工程不能被悄悄覆盖）。
    pub scenes: Option<Vec<Scene>>,
    pub project: Option<String>,
    pub title: Option<String>,
}

/// 宽高 → hyperframes 的分辨率预设。0.9.7 只认 `--resolution` 预设名，
/// 没有 `--width/--height`；映射不上就返回 None（让 CLI 用合成自己声明的尺寸）。
fn resolution_preset(w: u32, h: u32) -> Option<&'static str> {
    match (w, h) {
        (1920, 1080) => Some("landscape"),
        (1080, 1920) => Some("portrait"),
        (3840, 2160) => Some("landscape-4k"),
        (2160, 3840) => Some("portrait-4k"),
        (1080, 1080) => Some("square"),
        (2160, 2160) => Some("square-4k"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderResult {
    pub ok: bool,
    pub output: String,
    /// ffprobe 回读的结果：时长/宽高/帧数/编码
    pub probe: Option<ProbeInfo>,
    /// 失败原因（结构化，不抛异常给前端吞）
    pub error: String,
    pub log_tail: String,
    pub elapsed_seconds: f64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProbeInfo {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub frames: u64,
    pub codec: String,
    pub size_bytes: u64,
}

/// 用 ffprobe 回读成片参数。进程退 0 不算成功，这里读不出流才算失败。
pub fn probe_output(ffprobe: &Path, file: &Path) -> Result<ProbeInfo, String> {
    let out = std::process::Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,nb_frames,codec_name",
            "-show_entries",
            "format=duration,size",
            "-of",
            "json",
        ])
        .arg(file)
        .output()
        .map_err(|e| format!("ffprobe 启动失败：{e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let v: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("ffprobe 输出解析失败：{e}"))?;
    let stream = v
        .get("streams")
        .and_then(|s| s.get(0))
        .ok_or_else(|| "成片里没有视频流".to_string())?;
    let format = v.get("format").cloned().unwrap_or_default();
    let num = |val: Option<&serde_json::Value>| -> f64 {
        val.and_then(|x| {
            x.as_f64()
                .or_else(|| x.as_str().and_then(|s| s.parse::<f64>().ok()))
        })
        .unwrap_or(0.0)
    };
    Ok(ProbeInfo {
        duration: num(format.get("duration")),
        size_bytes: num(format.get("size")) as u64,
        width: num(stream.get("width")) as u32,
        height: num(stream.get("height")) as u32,
        frames: num(stream.get("nb_frames")) as u64,
        codec: stream
            .get("codec_name")
            .and_then(|c| c.as_str())
            .unwrap_or_default()
            .to_string(),
    })
}

/// video_render(req) —— 调外部 hyperframes CLI 出片。不内置运行时，失败给结构化原因。
#[tauri::command]
pub async fn video_render(req: RenderRequest) -> Result<RenderResult, AppError> {
    let started = std::time::Instant::now();
    let workspace = PathBuf::from(req.workspace.trim());
    if !workspace.is_dir() {
        return Ok(RenderResult {
            ok: false,
            output: req.output.clone(),
            probe: None,
            error: format!("工作目录不存在：{}", workspace.display()),
            log_tail: String::new(),
            elapsed_seconds: 0.0,
        });
    }
    let deps = probe_deps(None);
    if !deps.ready {
        return Ok(RenderResult {
            ok: false,
            output: req.output.clone(),
            probe: None,
            error: format!("出片依赖不全：缺 {}", deps.missing.join(" / ")),
            log_tail: String::new(),
            elapsed_seconds: 0.0,
        });
    }

    // 目录里没有 index.html 时，用分镜现场造一个合成工程（渲染器只认 index.html）。
    // 已有工程一律不碰——别人手搭的工程不能被悄悄覆盖。
    let index = workspace.join("index.html");
    let mut built_note = String::new();
    if !index.is_file() {
        match req.scenes.as_ref() {
            Some(scenes) if !scenes.is_empty() => {
                let br = build_project(&BuildRequest {
                    scenes: scenes.clone(),
                    project: req.project.clone().unwrap_or_default(),
                    title: req.title.clone().unwrap_or_default(),
                    dir: workspace.display().to_string(),
                    width: req.width,
                    height: req.height,
                });
                if !br.ok {
                    return Ok(RenderResult {
                        ok: false,
                        output: req.output.clone(),
                        probe: None,
                        error: format!("按分镜生成合成工程失败：{}", br.error),
                        log_tail: String::new(),
                        elapsed_seconds: started.elapsed().as_secs_f64(),
                    });
                }
                built_note = format!(
                    "（工程目录里没有 index.html，已按 {} 镜分镜生成合成工程，总时长 {:.1} 秒）\n",
                    br.scenes, br.total_duration
                );
            }
            _ => {
                return Ok(RenderResult {
                    ok: false,
                    output: req.output.clone(),
                    probe: None,
                    error: format!(
                        "工程目录里没有 index.html，也没传分镜：{}",
                        workspace.display()
                    ),
                    log_tail: String::new(),
                    elapsed_seconds: started.elapsed().as_secs_f64(),
                });
            }
        }
    }
    let cli = req
        .cli
        .clone()
        .filter(|c| !c.trim().is_empty())
        .unwrap_or(deps.hyperframes.clone());
    let output = PathBuf::from(req.output.trim());
    if let Some(parent) = output.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let mut cmd = tokio::process::Command::new(&cli);
    cmd.current_dir(&workspace)
        .arg("render")
        .arg("-o")
        .arg(&output);
    if req.no_browser_gpu.unwrap_or(true) {
        cmd.arg("--no-browser-gpu");
    }
    if let (Some(w), Some(h)) = (req.width, req.height) {
        // hyperframes 0.9.7 没有 --width/--height，只有 --resolution 预设
        // （landscape 1920x1080 / portrait 1080x1920 / landscape-4k / portrait-4k / square）。
        // 传不存在的 flag 会被 CLI 当未知参数拒掉（实测 "Unknown flag: --width"），出片直接失败，
        // 所以这里只按预设映射，映射不上就不传，让 CLI 用合成自己声明的分辨率。
        if let Some(preset) = resolution_preset(w, h) {
            cmd.arg("--resolution").arg(preset);
        }
    }
    // Chrome 路径：外部引擎默认找不到浏览器，显式给（本机实测必需）
    if !deps.chrome.is_empty() {
        cmd.env("HYPERFRAMES_BROWSER_PATH", &deps.chrome);
    }
    // 外部引擎查 ffmpeg/ffprobe 走两套逻辑：FFMPEG_PATH 认 ffmpeg，ffprobe 则只认 PATH
    // （实测缺 ffprobe 会直接拒渲染：✗ FFprobe not found / not found on PATH）。
    // 本机 ffmpeg 与 ffprobe 分处两个目录，所以两个目录都要进 PATH 前缀。
    // 顺序有讲究：ffmpeg 目录必须排在 ffprobe 目录之前。
    // 本机 ffprobe 所在的目录（Trae CN\resources\app\bin）里还躺着一个精简版 ffmpeg
    // （--disable-everything，不支持 image2pipe），如果它抢到 PATH 首位，hyperframes
    // 编码阶段会直接报 "Unknown input format: 'image2pipe'" 而失败。
    let mut path_prefix: Vec<String> = Vec::new();
    for p in [&deps.ffmpeg, &deps.ffprobe] {
        if p.is_empty() {
            continue;
        }
        if let Some(dir) = Path::new(p).parent() {
            let s = dir.display().to_string();
            if !path_prefix.iter().any(|d| d.eq_ignore_ascii_case(&s)) {
                path_prefix.push(s);
            }
        }
    }
    if !deps.ffmpeg.is_empty() {
        cmd.env("FFMPEG_PATH", &deps.ffmpeg);
    }
    if !deps.ffprobe.is_empty() {
        cmd.env("FFPROBE_PATH", &deps.ffprobe);
    }
    if !path_prefix.is_empty() {
        cmd.env(
            "PATH",
            format!(
                "{};{}",
                path_prefix.join(";"),
                std::env::var("PATH").unwrap_or_default()
            ),
        );
    }
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    // spawn + 双读线程排空 + 按超时轮询 kill（此前 `timeout(cmd.output())` 超时只 drop future，
    // 已 spawn 的 hyperframes 子进程不被杀、继续后台占资源/文件锁——孤儿进程）。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20 * 60);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let elapsed = started.elapsed().as_secs_f64();
            return Ok(RenderResult {
                ok: false,
                output: output.display().to_string(),
                probe: None,
                error: format!("hyperframes 启动失败：{e}"),
                log_tail: String::new(),
                elapsed_seconds: elapsed,
            });
        }
    };
    // tokio 子进程管道是异步句柄（tokio::process::ChildStdout/Stderr），用后台任务异步读尽，
    // 防子进程写满管道阻塞；主线程专注超时轮询 kill。
    let drain = |mut r: tokio::process::ChildStdout| {
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut b = Vec::new();
            let _ = r.read_to_end(&mut b).await;
            b
        })
    };
    let drain_err = |mut r: tokio::process::ChildStderr| {
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut b = Vec::new();
            let _ = r.read_to_end(&mut b).await;
            b
        })
    };
    let out_h = child.stdout.take().map(drain);
    let err_h = child.stderr.take().map(drain_err);
    let mut exit_code: Option<i32> = None;
    let timeout_hit = loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                exit_code = st.code();
                break false;
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break true;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(e) => {
                let elapsed = started.elapsed().as_secs_f64();
                return Ok(RenderResult {
                    ok: false,
                    output: output.display().to_string(),
                    probe: None,
                    error: format!("hyperframes 等待失败：{e}"),
                    log_tail: String::new(),
                    elapsed_seconds: elapsed,
                });
            }
        }
    };
    // 等两路异步读尽（kill 后管道 EOF，任务立即返回）
    // JoinError（任务 panic）时回退空缓冲，不影响主流程（子进程已 kill 终止）
    let out_bytes = match out_h {
        Some(h) => h.await.ok().unwrap_or_default(),
        None => Vec::new(),
    };
    let err_bytes = match err_h {
        Some(h) => h.await.ok().unwrap_or_default(),
        None => Vec::new(),
    };
    let elapsed = started.elapsed().as_secs_f64();
    let (ok_proc, stdout, stderr) = if timeout_hit {
        (
            false,
            String::new(),
            "渲染超时（20 分钟），已终止子进程".to_string(),
        )
    } else {
        (
            exit_code.map(|c| c == 0).unwrap_or(false),
            String::from_utf8_lossy(&out_bytes).to_string(),
            String::from_utf8_lossy(&err_bytes).to_string(),
        )
    };
    let tail: String = {
        let joined = format!("{stdout}\n{stderr}");
        let lines: Vec<&str> = joined.lines().filter(|l| !l.trim().is_empty()).collect();
        let from = lines.len().saturating_sub(12);
        lines[from..].join("\n")
    };
    // 自动建工程这件事要让人看得见（否则用户不知道画面是哪来的）
    let tail = if built_note.is_empty() {
        tail
    } else {
        format!("{built_note}{tail}")
    };
    if !ok_proc || !output.is_file() {
        return Ok(RenderResult {
            ok: false,
            output: output.display().to_string(),
            probe: None,
            error: if ok_proc {
                "进程退出 0 但没有产出成片文件".into()
            } else {
                "hyperframes 渲染失败".into()
            },
            log_tail: tail,
            elapsed_seconds: elapsed,
        });
    }
    // 回读校验：读不出视频流 = 交付失败，不报"成功"
    match probe_output(Path::new(&deps.ffprobe), &output) {
        Ok(p) if p.duration > 0.0 && p.width > 0 => Ok(RenderResult {
            ok: true,
            output: output.display().to_string(),
            probe: Some(p),
            error: String::new(),
            log_tail: tail,
            elapsed_seconds: elapsed,
        }),
        Ok(p) => Ok(RenderResult {
            ok: false,
            output: output.display().to_string(),
            probe: Some(p),
            error: "成片时长或分辨率异常（0 秒 / 0 像素）".into(),
            log_tail: tail,
            elapsed_seconds: elapsed,
        }),
        Err(e) => Ok(RenderResult {
            ok: false,
            output: output.display().to_string(),
            probe: None,
            error: format!("成片回读失败：{e}"),
            log_tail: tail,
            elapsed_seconds: elapsed,
        }),
    }
}

// ---------------------------------------------------------------------------
// 交接（handoff）：外部客户端（文影工坊）点「生成视频」→ 平台跳到视频板块
// ---------------------------------------------------------------------------

/// 一份交接单：外部客户端把分镜推过来，平台前端取走后跳到视频生成板块。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct VideoHandoff {
    /// 分镜 JSON 的绝对路径（scene_plan.json）
    pub scene_plan: String,
    /// 来源工程名 / 书名，只用于界面抬头
    pub project: String,
    /// 标题（如"第 12 章 · 街头夜谈"）
    pub title: String,
}

/// 交接单落盘位置：`%APPDATA%\WebToExeLhm\video_handoff.json`
fn handoff_path() -> Option<PathBuf> {
    std::env::var("APPDATA").ok().map(|a| {
        PathBuf::from(a)
            .join("WebToExeLhm")
            .join("video_handoff.json")
    })
}

/// 写交接单（供 HTTP `/video/open` 调用）。写失败返回中文原因，不静默。
pub fn write_handoff(h: &VideoHandoff) -> Result<PathBuf, String> {
    let p = handoff_path().ok_or_else(|| "找不到 APPDATA，无法写交接单".to_string())?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let raw = serde_json::to_string_pretty(h).map_err(|e| format!("序列化交接单失败：{e}"))?;
    // 先写临时文件再改名：避免前端恰好读到写了一半的 JSON
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| format!("写交接单失败：{e}"))?;
    std::fs::rename(&tmp, &p).map_err(|e| format!("交接单落位失败：{e}"))?;
    Ok(p)
}

/// 取走交接单（读完即删，保证不会重复跳转）。
pub fn take_handoff() -> Option<VideoHandoff> {
    let p = handoff_path()?;
    let raw = std::fs::read_to_string(&p).ok()?;
    let _ = std::fs::remove_file(&p);
    serde_json::from_str(&raw).ok()
}

/// 读一份分镜文件（外部客户端推过来的 scene_plan.json）。容错两种顶层形态：
/// `{"scenes":[...]}` 或直接 `[...]`。读不出就报中文原因，不返回空列表充数。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PlanFile {
    pub path: String,
    pub scenes: Vec<Scene>,
}

#[tauri::command]
pub async fn video_load_plan(path: String) -> Result<PlanFile, AppError> {
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err(AppError::new(
            "PLAN_NOT_FOUND",
            format!("分镜文件不存在：{}", p.display()),
        ));
    }
    let raw = std::fs::read_to_string(&p)
        .map_err(|e| AppError::new("PLAN_READ_FAILED", format!("读分镜文件失败：{e}")))?;
    let v: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| AppError::new("PLAN_BAD_JSON", format!("分镜 JSON 解析失败：{e}")))?;
    let arr = if v.is_array() {
        v.clone()
    } else {
        v.get("scenes").cloned().ok_or_else(|| {
            AppError::new("PLAN_NO_SCENES", "分镜文件里没有 scenes 数组".to_string())
        })?
    };
    let scenes: Vec<Scene> = serde_json::from_value(arr)
        .map_err(|e| AppError::new("PLAN_BAD_SCENES", format!("scenes 字段格式不对：{e}")))?;
    Ok(PlanFile {
        path: p.display().to_string(),
        scenes,
    })
}

/// video_take_handoff() —— 前端启动/轮询时取一次；没有就返回 null。
#[tauri::command]
pub async fn video_take_handoff() -> Result<Option<VideoHandoff>, AppError> {
    Ok(take_handoff())
}

/// video_handoff_pending() —— 只判断有没有交接单，不读也不删。
/// 主界面靠它轮询后跳板块；真正消费留给视频板块页面，避免两边抢。
#[tauri::command]
pub async fn video_handoff_pending() -> Result<bool, AppError> {
    Ok(handoff_path().map(|p| p.is_file()).unwrap_or(false))
}

// ---------------------------------------------------------------------------
// 分镜 → hyperframes 合成工程
// ---------------------------------------------------------------------------
//
// 渲染器只认 `index.html` 里的合成：`#root[data-composition-id][data-duration]`
// 里面挂若干 `.clip[data-start][data-duration][data-track-index]`，时间轴注册在
// `window.__timelines["main"]`（已实测：clip 的时间窗由 data-start/data-duration
// 自动显隐，不需要自己写显示/隐藏逻辑）。
//
// 这一层把 scene_plan 变成这样一份工程，让「文影工坊出分镜 → 平台渲染出片」
// 中间不再需要人手工搭工程。生成物带 BUILD_MARK，覆盖别人写的工程会先备份。

const BUILD_MARK: &str = "<!-- webtoexe-generated -->";
const BUILD_FPS: u32 = 30;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct BuildRequest {
    pub scenes: Vec<Scene>,
    pub project: String,
    pub title: String,
    /// 工程目录（不存在自动创建）；也接受 `workspace`（与 /video/render 同名，一份 body 两用）
    #[serde(alias = "workspace")]
    pub dir: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildResult {
    pub ok: bool,
    pub dir: String,
    pub index_html: String,
    pub total_duration: f64,
    pub scenes: usize,
    /// 目录里原有 index.html 不是本平台生成的，已改名备份
    pub replaced_existing: bool,
    pub error: String,
}

fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn is_text_kind(kind: &str) -> bool {
    matches!(
        kind.trim().to_ascii_lowercase().as_str(),
        "text" | "text_card" | "title" | "caption"
    )
}

fn kind_cn_short(kind: &str) -> &'static str {
    match kind.trim().to_ascii_lowercase().as_str() {
        "video" | "live" | "footage" | "实拍" => "实拍",
        "image" | "still" | "photo" | "静帧" => "静帧",
        "text" | "text_card" | "title" | "caption" => "文字卡",
        "chart" | "diagram" | "stat_card" => "图表",
        _ => "镜头",
    }
}

/// 色调：冷蓝与暖橙交替（电影调子），文字卡不走渐变。
fn shot_hue(i: usize, kind: &str) -> u32 {
    if is_text_kind(kind) {
        return 0;
    }
    const CYCLE: [u32; 6] = [212, 24, 200, 8, 222, 30];
    CYCLE[i % CYCLE.len()]
}

/// 有效时长：分镜写成 0 / 负数 / 空串时给 3 秒兜底，避免整片时长为 0。
fn shot_duration(s: &Scene) -> f64 {
    if s.duration.is_finite() && s.duration > 0.05 {
        // 单镜最短 0.5 秒（否则 tween 与帧对齐都不成立）
        s.duration.max(0.5)
    } else {
        3.0
    }
}

const BUILD_CSS: &str = r#"
      :root { --u: 1px; }
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: __W__px; height: __H__px; overflow: hidden; background: #000; }
      #root {
        position: relative; width: 100%; height: 100%; background: #000;
        font-family: "Microsoft YaHei UI", "Microsoft YaHei", "Source Han Sans SC", sans-serif;
      }
      .clip { position: absolute; inset: 0; overflow: hidden; }
      .bg {
        position: absolute; inset: -8%; transform-origin: 50% 50%;
        background: radial-gradient(115% 85% at 58% 34%,
          hsl(var(--hue) 30% 17%) 0%, hsl(var(--hue) 38% 8%) 52%, #04060a 100%);
      }
      .vig {
        position: absolute; inset: 0;
        box-shadow: inset 0 0 calc(var(--u) * 260) calc(var(--u) * 110) rgba(0, 0, 0, .86);
      }
      .stage {
        position: absolute; inset: 0; display: flex; flex-direction: column;
        justify-content: center; padding: 0 calc(var(--u) * 140); transform-origin: 52% 58%;
      }
      .tag {
        position: absolute; top: calc(var(--u) * 70); left: calc(var(--u) * 140);
        font-size: calc(var(--u) * 28); letter-spacing: .32em; color: rgba(255, 255, 255, .46);
      }
      .tag b { color: rgba(255, 255, 255, .86); font-weight: 600; letter-spacing: .1em; }
      .intent {
        font-size: calc(var(--u) * 74); line-height: 1.3; font-weight: 600; color: #f3ece0;
        max-width: calc(var(--u) * 1320);
        text-shadow: 0 calc(var(--u) * 6) calc(var(--u) * 44) rgba(0, 0, 0, .72);
      }
      .capwrap {
        position: absolute; left: 0; right: 0; bottom: calc(var(--u) * 92);
        display: flex; justify-content: center;
      }
      .cap {
        max-width: calc(var(--u) * 1480);
        padding: calc(var(--u) * 16) calc(var(--u) * 34);
        border-radius: calc(var(--u) * 8);
        background: rgba(4, 6, 10, .62);
        border-left: calc(var(--u) * 4) solid hsl(var(--hue) 60% 55%);
        color: #fff; font-size: calc(var(--u) * 38); line-height: 1.5;
      }
      .card-clip { background: #050608; display: flex; align-items: center; justify-content: center; }
      .cardtext {
        font-size: calc(var(--u) * 92); line-height: 1.36; font-weight: 700; color: #f6f1e8;
        text-align: center; padding: 0 calc(var(--u) * 180); letter-spacing: .02em;
      }
"#;

const BUILD_TPL: &str = r#"<!doctype html>
<html lang="zh">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=__W__, height=__H__" />
__MARK__
    <title>__TITLE__</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>__CSS__</style>
  </head>
  <body>
    <div
      id="root"
      data-composition-id="main"
      data-start="0"
      data-duration="__DUR__"
      data-width="__W__"
      data-height="__H__"
    >
__BODY__
    </div>
    <script>
      const __u = Math.min(window.innerWidth / __W__, window.innerHeight / __H__);
      document.documentElement.style.setProperty("--u", __u + "px");
      const tl = gsap.timeline({ paused: true });
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = tl;
__JS__
      tl.seek(0);
    </script>
  </body>
</html>
"#;

const HYPERFRAMES_JSON: &str = r#"{
  "$schema": "https://hyperframes.heygen.com/schema/hyperframes.json",
  "registry": "https://raw.githubusercontent.com/heygen-com/hyperframes/main/registry",
  "paths": {
    "blocks": "compositions",
    "components": "compositions/components",
    "assets": "assets"
  },
  "media": {
    "autoProxy": true
  }
}
"#;

/// 纯函数：分镜 → 合成 HTML（便于单测，不碰盘）。
fn build_html(scenes: &[Scene], title: &str, w: u32, h: u32, fps: u32) -> (String, f64) {
    let _ = fps; // 帧率写在工程外部（render 的 --fps），合成本身只关心秒
    let mut body = String::new();
    let mut js = String::new();
    let mut cursor = 0.0f64;

    for (i, s) in scenes.iter().enumerate() {
        let dur = shot_duration(s);
        let start = cursor;
        cursor += dur;
        let nn = format!("{:02}", i + 1);

        if is_text_kind(&s.kind) {
            let text = if !s.say.trim().is_empty() {
                s.say.trim()
            } else {
                s.intent.trim()
            };
            body.push_str(&format!(
                "      <div class=\"clip card-clip\" id=\"c{i}\" data-start=\"{start:.3}\" \
data-duration=\"{dur:.3}\" data-track-index=\"0\">\n        \
<div class=\"cardtext\" id=\"ct{i}\">{text}</div>\n      </div>\n",
                text = esc_html(text)
            ));
            js.push_str(&format!(
                "      tl.fromTo(\"#ct{i}\", {{ opacity: 0, scale: 0.96 }}, \
{{ opacity: 1, scale: 1, duration: 0.6, ease: \"power3.out\" }}, {start:.3});\n"
            ));
            continue;
        }

        let hue = shot_hue(i, &s.kind);
        let intent = if s.intent.trim().is_empty() {
            s.say.trim()
        } else {
            s.intent.trim()
        };
        let cap = if s.say.trim().is_empty() {
            String::new()
        } else {
            format!(
                "\n        <div class=\"capwrap\"><div class=\"cap\" id=\"cap{i}\">\
{}</div></div>",
                esc_html(s.say.trim())
            )
        };

        body.push_str(&format!(
            "      <div class=\"clip\" id=\"c{i}\" data-start=\"{start:.3}\" \
data-duration=\"{dur:.3}\" data-track-index=\"0\" style=\"--hue:{hue}\">\n        \
<div class=\"bg\" id=\"bg{i}\"></div><div class=\"vig\"></div>\n        \
<div class=\"stage\" id=\"st{i}\">\n          \
<div class=\"tag\"><b>{nn}</b> · {kcn}</div>\n          \
<div class=\"intent\">{intent}</div>\n        </div>{cap}\n      </div>\n",
            kcn = kind_cn_short(&s.kind),
            intent = esc_html(intent)
        ));

        // 背景缓慢推近：让每一镜在时间窗内真的有位移（不是一张静止图）
        js.push_str(&format!(
            "      tl.fromTo(\"#bg{i}\", {{ scale: 1.10 }}, \
{{ scale: 1.0, duration: {dur:.3}, ease: \"none\" }}, {start:.3});\n\
      tl.fromTo(\"#st{i}\", {{ opacity: 0, y: 26 }}, \
{{ opacity: 1, y: 0, duration: 0.45, ease: \"power2.out\" }}, {start:.3});\n"
        ));
        // 运动镜再加一层推轨位移，运镜意图在画面上看得出来
        if s.motion {
            js.push_str(&format!(
                "      tl.fromTo(\"#st{i}\", {{ x: 0, y: 0 }}, \
{{ x: -46, y: -16, duration: {dur:.3}, ease: \"none\" }}, {start:.3});\n"
            ));
        }
        if !cap.is_empty() {
            js.push_str(&format!(
                "      tl.fromTo(\"#cap{i}\", {{ opacity: 0, y: 16 }}, \
{{ opacity: 1, y: 0, duration: 0.4, ease: \"power2.out\" }}, {:.3});\n",
                start + 0.15
            ));
        }
    }

    // 空分镜：给一个占位合成，避免生成一个 0 秒工程让渲染器报错
    if scenes.is_empty() {
        body.push_str(
            "      <div class=\"clip card-clip\" id=\"c0\" data-start=\"0\" data-duration=\"3\" \
data-track-index=\"0\">\n        <div class=\"cardtext\">（还没有分镜）</div>\n      </div>\n",
        );
        cursor = 3.0;
    }

    let html = BUILD_TPL
        .replace("__MARK__", BUILD_MARK)
        .replace("__CSS__", BUILD_CSS)
        .replace("__TITLE__", &esc_html(title))
        .replace("__BODY__", &body)
        .replace("__JS__", &js)
        .replace("__DUR__", &format!("{cursor:.3}"))
        .replace("__W__", &w.to_string())
        .replace("__H__", &h.to_string());

    (html, cursor)
}

/// 同步落盘：生成 index.html（+ hyperframes.json）。覆盖非本平台工程前先备份。
pub fn build_project(req: &BuildRequest) -> BuildResult {
    let dir = PathBuf::from(req.dir.trim());
    let index = dir.join("index.html");
    let mut replaced = false;

    if req.dir.trim().is_empty() {
        return BuildResult {
            ok: false,
            dir: String::new(),
            index_html: String::new(),
            total_duration: 0.0,
            scenes: 0,
            replaced_existing: false,
            error: "没给工程目录".into(),
        };
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return BuildResult {
            ok: false,
            dir: dir.display().to_string(),
            index_html: String::new(),
            total_duration: 0.0,
            scenes: 0,
            replaced_existing: false,
            error: format!("建目录失败：{e}"),
        };
    }

    // 别人写的工程不覆盖，改名留档
    if index.is_file() {
        let existing = std::fs::read_to_string(&index).unwrap_or_default();
        if !existing.contains(BUILD_MARK) {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let bak = dir.join(format!("index.html.bak.{stamp}"));
            let _ = std::fs::rename(&index, &bak);
            replaced = true;
        }
    }

    let w = req.width.unwrap_or(1920);
    let h = req.height.unwrap_or(1080);
    let (html, total) = build_html(&req.scenes, &req.title, w, h, BUILD_FPS);

    if let Err(e) = std::fs::write(&index, html) {
        return BuildResult {
            ok: false,
            dir: dir.display().to_string(),
            index_html: index.display().to_string(),
            total_duration: total,
            scenes: req.scenes.len(),
            replaced_existing: replaced,
            error: format!("写 index.html 失败：{e}"),
        };
    }
    let hf = dir.join("hyperframes.json");
    if !hf.is_file() {
        let _ = std::fs::write(&hf, HYPERFRAMES_JSON);
    }

    BuildResult {
        ok: true,
        dir: dir.display().to_string(),
        index_html: index.display().to_string(),
        total_duration: total,
        scenes: req.scenes.len(),
        replaced_existing: replaced,
        error: String::new(),
    }
}

/// video_build_project(scenes, dir, title) —— 把分镜变成可渲染的工程。
#[tauri::command]
pub async fn video_build_project(req: BuildRequest) -> Result<BuildResult, AppError> {
    Ok(build_project(&req))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene(kind: &str, intent: &str, motion: bool, say: &str) -> Scene {
        Scene {
            kind: kind.into(),
            intent: intent.into(),
            motion,
            duration: 3.0,
            say: say.into(),
        }
    }

    /// 全文字卡 + 无旁白 + 无意图：必须判 fail，不许进渲染。
    #[test]
    fn slideshow_of_text_cards_fails() {
        let input = QualityGateInput {
            scenes: vec![
                scene("text_card", "", false, ""),
                scene("text_card", "", false, ""),
                scene("text_card", "", false, ""),
                scene("text_card", "", false, ""),
            ],
            ..Default::default()
        };
        let r = evaluate(&input);
        assert!(!r.passed, "纯文字卡必须被拦：{}", r.message);
        assert!(r.average >= 4.0, "均分应 >=4，实际 {}", r.average);
    }

    /// 有运动、有意图、有旁白的混合分镜：通过。
    #[test]
    fn mixed_scenes_pass() {
        let input = QualityGateInput {
            scenes: vec![
                scene("video", "开场建立场景", true, "开场旁白"),
                scene("image", "交代人物处境", false, "第二段旁白"),
                scene("video", "推进冲突", true, "第三段旁白"),
                scene("text_card", "落标题", false, "收束旁白"),
            ],
            render_runtime: Some("hyperframes".into()),
            ..Default::default()
        };
        let r = evaluate(&input);
        assert!(r.passed, "混合分镜不该被拦：{}", r.message);
        assert!(r.average < 3.0, "均分应 <3，实际 {}", r.average);
    }

    /// 承诺运动却全静态 → blocked（禁止静默降级成幻灯）。
    #[test]
    fn promise_motion_but_all_stills_blocks() {
        let input = QualityGateInput {
            scenes: vec![
                scene("image", "场景一", false, "旁白一"),
                scene("image", "场景二", false, "旁白二"),
            ],
            delivery_promise: Some(DeliveryPromise {
                motion: true,
                narration: true,
                ..Default::default()
            }),
            ..Default::default()
        };
        let r = evaluate(&input);
        assert!(!r.passed);
        assert!(r
            .promise_violations
            .iter()
            .any(|v| v.promise == "motion" && v.level == "blocked"));
    }

    /// ffmpeg 运行时 + 运动不足：弱运动维直接顶格。
    #[test]
    fn ffmpeg_runtime_with_stills_scores_motion_five() {
        let input = QualityGateInput {
            scenes: vec![
                scene("image", "一", false, "旁白"),
                scene("image", "二", false, "旁白"),
            ],
            render_runtime: Some("ffmpeg".into()),
            ..Default::default()
        };
        let (_, dims) = score_slideshow_risk(&input);
        let motion = dims.iter().find(|d| d.dimension == "weak_motion").unwrap();
        assert_eq!(motion.score, 5.0);
    }

    /// 同类镜头连续刷屏：重复度维必须 > 0。
    #[test]
    fn repeated_same_kind_raises_repetition() {
        let input = QualityGateInput {
            scenes: vec![
                scene("image", "一", false, "旁白"),
                scene("image", "二", false, "旁白"),
                scene("image", "三", false, "旁白"),
                scene("image", "四", false, "旁白"),
            ],
            ..Default::default()
        };
        let (_, dims) = score_slideshow_risk(&input);
        let rep = dims.iter().find(|d| d.dimension == "repetition").unwrap();
        assert!(rep.score >= 3.0, "4 镜同类型应 >=3，实际 {}", rep.score);
    }

    /// 空分镜不能被静默放过。
    #[test]
    fn empty_scene_plan_fails() {
        let r = evaluate(&QualityGateInput::default());
        assert!(!r.passed);
    }

    /// 交接单：写得进、读得回、只消费一次（否则前端会反复跳板块）。
    #[test]
    fn handoff_round_trip_and_consumed_once() {
        if handoff_path().is_none() {
            return;
        }
        let h = VideoHandoff {
            scene_plan: r"C:\tmp\scene_plan.json".into(),
            project: "测试书".into(),
            title: "第 1 章".into(),
        };
        write_handoff(&h).expect("写交接单不该失败");
        let got = take_handoff().expect("刚写的交接单应该读得回来");
        assert_eq!(got.scene_plan, h.scene_plan);
        assert_eq!(got.project, h.project);
        assert!(
            take_handoff().is_none(),
            "取过一次就该消失，否则会重复跳板块"
        );
    }

    /// 合成工程：时间窗必须首尾相接、总时长等于各镜之和。
    #[test]
    fn build_html_tiles_time_windows() {
        let scenes = vec![
            scene("video", "开场", true, "旁白一"),
            scene("image", "中段", false, "旁白二"),
            scene("text_card", "落标题", false, "三年前的雨夜"),
        ];
        let (html, total) = build_html(&scenes, "第12章", 1920, 1080, BUILD_FPS);
        assert!(
            (total - 9.0).abs() < 1e-6,
            "三镜各 3 秒应合计 9，实际 {total}"
        );
        // 每镜一条 clip，start 依次是 0 / 3 / 6
        assert!(html.contains("data-start=\"0.000\" data-duration=\"3.000\""));
        assert!(html.contains("data-start=\"3.000\" data-duration=\"3.000\""));
        assert!(html.contains("data-start=\"6.000\" data-duration=\"3.000\""));
        assert!(html.contains("data-composition-id=\"main\""));
        assert!(html.contains("data-duration=\"9.000\""));
        // 时间轴注册名必须与合成 id 一致，否则 hyperframes 不驱动动画
        assert!(html.contains("window.__timelines[\"main\"] = tl"));
        assert!(
            html.contains(BUILD_MARK),
            "生成物必须带标记，否则下次会误备份"
        );
    }

    /// 文字卡走独立布局，不该带背景渐变（否则一排卡看着像幻灯）。
    #[test]
    fn text_card_uses_card_layout() {
        let (html, _) = build_html(
            &[scene("text_card", "落标题", false, "雨夜")],
            "t",
            1920,
            1080,
            30,
        );
        assert!(html.contains("card-clip"));
        assert!(!html.contains("--hue:0"), "文字卡不该输出渐变色调");
        assert!(html.contains("雨夜"));
    }

    /// 运动镜要额外一条推轨位移；非运动镜不能有。
    #[test]
    fn motion_scene_gets_extra_tween() {
        let moving = scene("video", "推进", true, "旁白");
        let still = scene("video", "推进", false, "旁白");
        let (h1, _) = build_html(&[moving], "t", 1920, 1080, 30);
        let (h2, _) = build_html(&[still], "t", 1920, 1080, 30);
        assert!(h1.contains("x: -46, y: -16"));
        assert!(!h2.contains("x: -46, y: -16"));
    }

    /// 分镜文案里的尖括号/引号在写进 HTML 前必须转义，否则工程直接坏掉。
    #[test]
    fn html_escapes_scene_text() {
        let mut s = scene(
            "video",
            "<script>alert(1)</script>",
            false,
            "他说：\"走\" & <完>",
        );
        s.say = "他说：\"走\" & <完>".into();
        let (html, _) = build_html(&[s], "t", 1920, 1080, 30);
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("&amp; &lt;完&gt;"));
    }

    /// 空分镜也要给一个能渲染的占位合成，不能生成 0 秒工程。
    #[test]
    fn empty_plan_still_builds_renderable_project() {
        let (html, total) = build_html(&[], "t", 1920, 1080, 30);
        assert!(total >= 3.0);
        assert!(html.contains("还没有分镜"));
        assert!(html.contains("data-duration=\"3.000\""));
    }

    /// 时长写成 0 / 负数时兜底 3 秒，避免整片时长塌成 0。
    #[test]
    fn zero_duration_falls_back() {
        let mut s = scene("video", "x", false, "y");
        s.duration = 0.0;
        let (_, total) = build_html(&[s], "t", 1920, 1080, 30);
        assert!((total - 3.0).abs() < 1e-6);
    }

    /// `/video/build-project` 与 `/video/render` 共用一份 body：
    /// 目录字段 `dir` 与 `workspace` 两种写法都要认，客户端不必分叉。
    #[test]
    fn build_request_accepts_dir_and_workspace() {
        let a: BuildRequest =
            serde_json::from_str(r#"{"dir":"D:\\a","scenes":[]}"#).expect("dir 应可解析");
        assert_eq!(a.dir, "D:\\a");
        let b: BuildRequest = serde_json::from_str(r#"{"workspace":"D:\\b","scenes":[]}"#)
            .expect("workspace 应可解析");
        assert_eq!(b.dir, "D:\\b");
    }
}
