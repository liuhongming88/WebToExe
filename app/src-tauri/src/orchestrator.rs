//! 主脑调度循环（Orchestrator Loop）
//!
//! 前端调用大模型（主脑），主脑返回严格的 JSON 字符串，形如：
//!   {"action": "write_file",  "path": "src/main.cpp", "content": "..."}
//!   {"action": "apply_patch", "path": "src/main.cpp", "search": "...", "replace": "..."}
//!   {"action": "finish",      "message": "任务已完成"}
//!
//! 本模块负责：
//!   1. 从大模型返回文本中提取 JSON 动作（容忍 ```json 代码块 / 前后夹带文字）；
//!   2. 分派执行：write_file 落盘、apply_patch 走 commands::patch（容忍空格/缩进差异）、finish 结束；
//!   3. 每次 write_file / apply_patch 后自动触发编译（g++），失败则清洗 stderr 作为下一轮大模型输入；
//!   4. 轮次上限 max_turns，超过直接熔断报错，防止无限死循环。
//!
//! 编译与主脑调用均以闭包注入（`compiler` / `model`）：
//!   - 生产环境：`gpp_compile` 真实调用 g++；主脑由前端驱动；
//!   - 测试环境：注入 Mock 编译器与 Mock 主脑，保证 cargo test 不依赖真实工具链。
//!
//! 该模块为纯核心逻辑（不持有 tauri AppHandle），可在无 GUI 环境下单元测试。

use crate::commands::patch::{apply_blocks, PatchBlock};
use crate::error::AppError;
use crate::security;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 默认最大轮次：超过即熔断，防止主脑反复失败导致死循环。
///
/// 生产 IPC 单步入口由前端持有轮次计数；完整循环 `run_loop` 也以此作为建议上限。
/// `#[allow(dead_code)]`：目前生产走单步 `orchestrator_step`，此常量供前端/完整循环接入时使用。
#[allow(dead_code)]
pub const DEFAULT_MAX_TURNS: usize = 5;
/// 单轮编译 stderr 清洗后回传主脑的错误行上限（g++ note/caret 很啰嗦，只保留 error: 行）。
const MAX_FEEDBACK_LINES: usize = 30;

/// 主脑协议 System Prompt：只允许输出 write_file / apply_patch / finish 三种 JSON 动作。
///
/// 核心约束：整段回复必须就是 JSON 本身——禁止 ```json 代码块、禁止解释文字、禁止多对象。
/// 这样 `parse_action`（先 `sanitize_brain_text` 再 serde）才能稳定命中，不再依赖正则抓代码块。
pub const BRAIN_PROTOCOL_SYSTEM: &str = r##"你是 WebToExe 的「主脑协议执行器」，负责把用户需求逐步落成可编译的 C++ 工程。
【唯一输出格式】每次只输出一个 JSON 对象，三种动作之一：
  {"action": "write_file",  "path": "src/main.cpp", "content": "完整C++源码"}
  {"action": "apply_patch", "path": "src/main.cpp", "search": "待替换的精确片段", "replace": "替换后的片段"}
  {"action": "finish",      "message": "任务完成说明"}
【铁律】
1. 禁止输出 Markdown 代码块（```json ... ```）、禁止任何解释文字、禁止多个 JSON 对象；整段回复必须就是 JSON 本身。
2. write_file 的 content 必须是完整可编译源码（含 #include 与 main）；path 必须是相对工程根的路径（src/...）。
3. apply_patch 的 search 必须在目标文件里精确存在；search 与 replace 之间的空白/缩进差异会被平台容忍，但内容必须唯一。
4. 编译报错会以用户消息回传（g++ error 行）；请据此用 apply_patch 精准修复，不要重写整份文件，除非改动面太大。
5. 只有确认工程已完整且可编译时才发 finish；否则继续 write_file / apply_patch。"##;

/// 组装发给主脑的 User Prompt。
///
/// 首轮：只带原始需求；后续轮：原始需求 + 上一次编译失败的清洗 stderr（g++ error 行）。
/// 主脑据此用 apply_patch 修复，形成「写码 → 编译 → 报错回传 → 补丁 → 再编译」闭环。
pub fn build_brain_user_prompt(requirement: &str, feedback: Option<&str>) -> String {
    match feedback {
        Some(fb) if !fb.trim().is_empty() => format!(
            "【原始需求】\n{requirement}\n\n\
             【上一次 g++ 编译失败，请精准修复】\n{fb}\n\n\
             请只输出一个 JSON 动作（write_file / apply_patch / finish）。"
        ),
        _ => format!(
            "【需求】\n{requirement}\n\n\
             请只输出一个 JSON 动作（write_file / apply_patch / finish）。"
        ),
    }
}

// ---------------------------------------------------------------------------
// 动作模型（严格 JSON 契约）
// ---------------------------------------------------------------------------

/// 主脑可下达的三种动作。serde tag 严格匹配 `action` 字段：
///   write_file / apply_patch / finish（snake_case）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BrainAction {
    /// 整份覆盖写文件。
    WriteFile {
        path: String,
        content: String,
    },
    /// 局部补丁：search 命中后替换为 replace，容忍空格与缩进差异。
    ApplyPatch {
        path: String,
        search: String,
        replace: String,
    },
    /// 任务完成。
    Finish {
        message: String,
    },
}

/// 已执行动作的记录（供上层展示）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedAction {
    /// "write_file" | "apply_patch"
    pub kind: String,
    pub path: String,
}

/// 调度循环的整体结果。
///
/// `#[allow(dead_code)]`：`run_loop` 是完整循环的返回类型，供前端驱动接入时使用；
/// 当前 IPC 单步入口 `orchestrator_step` 返回更轻量的 `StepOutcome`。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopOutcome {
    /// true = 正常结束（finish 或编译通过）；false = 熔断（见 MaxTurnsExceeded）
    pub finished: bool,
    /// 实际消耗的轮次（每处理一个动作算一轮）
    pub turns_used: usize,
    /// 结束消息（finish.message 或「编译通过」）
    pub message: String,
    pub actions: Vec<ExecutedAction>,
}

/// 一次编译的结果。
#[derive(Debug, Clone)]
pub struct CompileOutcome {
    pub ok: bool,
    pub stderr: String,
    /// 成功时产出 exe 的绝对路径（gpp_build 才有；gpp_compile 语法检查为 None）
    pub exe_path: Option<PathBuf>,
}

impl CompileOutcome {
    pub fn new(ok: bool, stderr: impl Into<String>) -> Self {
        Self {
            ok,
            stderr: stderr.into(),
            exe_path: None,
        }
    }
}

/// 调度循环错误。
#[derive(Debug, thiserror::Error)]
pub enum OrchestratorError {
    #[error("无法从大模型返回中提取 JSON 动作")]
    NoJson,
    #[error("动作 JSON 解析失败：{0}")]
    JsonParse(String),
    #[error("未知动作：{0}")]
    UnknownAction(String),
    #[error("路径非法：{0}")]
    PathInvalid(String),
    #[error("写入文件失败：{0}")]
    WriteFailed(String),
    #[error("读取文件失败：{0}")]
    ReadFailed(String),
    #[error("补丁应用失败：{0}")]
    PatchFailed(String),
    #[error("主脑调用失败：{0}")]
    ModelCall(String),
    #[error("超过最大轮次 {turns}，已熔断")]
    MaxTurnsExceeded { turns: usize },
}

impl From<OrchestratorError> for AppError {
    fn from(e: OrchestratorError) -> Self {
        use OrchestratorError::*;
        // AI 协议错误统一映射为 AI_PROTOCOL_ERROR（前端/主脑可识别），
        // 彻底无法解析的 JSON（少括号 / 非 JSON / 未知动作）绝不崩溃，而是带码返回。
        let (code, message) = match e {
            MaxTurnsExceeded { turns } => ("ORCH_MAX_TURNS", format!("超过最大轮次 {turns}，已熔断")),
            NoJson => (
                "AI_PROTOCOL_ERROR",
                "主脑返回中未找到可解析的 JSON 动作".into(),
            ),
            JsonParse(m) => ("AI_PROTOCOL_ERROR", format!("主脑 JSON 解析失败：{m}")),
            UnknownAction(a) => ("AI_PROTOCOL_ERROR", a),
            PathInvalid(p) => ("ORCH_PATH_INVALID", p),
            WriteFailed(m) => ("ORCH_WRITE_FAILED", m),
            ReadFailed(m) => ("ORCH_READ_FAILED", m),
            PatchFailed(m) => ("ORCH_PATCH_FAILED", m),
            ModelCall(m) => ("ORCH_MODEL_CALL", m),
        };
        AppError::new(code, message)
    }
}

// ---------------------------------------------------------------------------
// JSON 提取
// ---------------------------------------------------------------------------

/// 主脑协议返回文本的清洗入口：剥离 Markdown 围栏 / 前后噪音 / 畸形引号，
/// 只保留最外层 JSON 对象。彻底无法提取时返回 None（上层抛 AI_PROTOCOL_ERROR）。
///
/// 比 `extract_json` 多一层防御：处理「```json 标识 + 首尾空白 + 中文引号误用 + 尾随逗号」。
pub fn sanitize_brain_text(text: &str) -> Option<String> {
    // 1) 中文引号误用（“ ” ‘ ’）→ 半角引号，防 serde 因全角引号直接失败
    let normalized: String = text
        .chars()
        .map(|c| match c {
            '\u{201C}' | '\u{201D}' => '"',
            '\u{2018}' | '\u{2019}' => '\'',
            other => other,
        })
        .collect();

    // 2) 走括号配对提取（内部已处理 ```json 代码块与字符串内 {}）
    let Some(raw) = extract_json(&normalized) else {
        return None;
    };

    // 3) 尾随逗号修复：JSON 标准不允许对象/数组最后一个成员后有逗号，
    //    主脑偶发输出 `{...,}` → 剥掉最后一个逗号再交给 serde。
    let trimmed = raw.trim();
    Some(strip_trailing_commas(trimmed))
}

/// 剥离对象/数组内最后一个成员后的尾随逗号（只处理最外层最末一个逗号，足够应对主脑偶发）。
///
/// 只检查最外层最末的 `}` / `]`：若其前（跳过空白）紧跟一个逗号，则**只剥掉该逗号**，
/// 保留闭合括号本身（早期实现 `&json[..j-1]` 会连闭合括号一起删掉，导致 EOF while parsing）。
fn strip_trailing_commas(json: &str) -> String {
    let bytes = json.as_bytes();
    let n = bytes.len();
    if n == 0 {
        return json.to_string();
    }
    let last = bytes[n - 1];
    if last != b'}' && last != b']' {
        return json.to_string();
    }
    // 从最末闭合括号往前跳过空白，找前一个有效字符
    let mut j = n - 1;
    while j > 0 && bytes[j - 1].is_ascii_whitespace() {
        j -= 1;
    }
    if j > 0 && bytes[j - 1] == b',' {
        let c = j - 1; // 逗号下标
        // 只移除逗号，保留其后（含闭合括号）的所有字符
        return format!("{}{}", &json[..c], &json[c + 1..]);
    }
    json.to_string()
}

/// 解析大模型返回文本为 BrainAction（先走清洗）。
pub fn parse_action(text: &str) -> Result<BrainAction, OrchestratorError> {
    let Some(clean) = sanitize_brain_text(text) else {
        return Err(OrchestratorError::NoJson);
    };
    serde_json::from_str::<BrainAction>(&clean)
        .map_err(|e| OrchestratorError::JsonParse(e.to_string()))
}

/// 从大模型返回文本中提取最外层 JSON 对象子串。
///
/// 依次尝试：
///   1. 整段 trim 后即以 `{` 开头（纯 JSON）；
///   2. ```json ... ``` / ``` ... ``` 代码块内；
///   3. 全文扫描第一个 `{`，按括号配对（跳过字符串字面量）截取。
pub fn extract_json(text: &str) -> Option<&str> {
    let t = text.trim();
    if t.starts_with('{') {
        return Some(t);
    }
    // 代码块：```json ... ``` 或 ``` ... ```
    if let Some(start) = t.find("```") {
        let after = &t[start + 3..];
        // 跳过紧跟的语言标识行（json / cpp / 空）
        let body_start = after.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after[body_start..];
        if let Some(end) = body.rfind("```") {
            if let Some(found) = scan_braces(&body[..end]) {
                return Some(found);
            }
        }
    }
    scan_braces(t)
}

/// 从第一个 `{` 开始做括号配对，跳过字符串与转义，返回最外层对象。
fn scan_braces(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let start = s.find('{')?;
    let mut depth = 0usize;
    let mut in_str = false;
    let mut esc = false;
    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    // start 与 i 都是 ASCII 字节（{ / }），一定是 char 边界
                    return Some(&s[start..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 动作执行
// ---------------------------------------------------------------------------

/// 写入目标文件（自动创建父目录），路径经越界防护。
fn write_file(root: &Path, rel: &str, content: &str) -> Result<(), OrchestratorError> {
    let target = security::normalize_inside(root, rel).map_err(|e| {
        OrchestratorError::PathInvalid(e.message.clone())
    })?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| OrchestratorError::WriteFailed(format!("创建目录失败：{e}")))?;
    }
    std::fs::write(&target, content)
        .map_err(|e| OrchestratorError::WriteFailed(format!("{}：{e}", target.display())))?;
    Ok(())
}

/// 读取目标文件。
fn read_file(root: &Path, rel: &str) -> Result<String, OrchestratorError> {
    let target = security::normalize_inside(root, rel).map_err(|e| {
        OrchestratorError::PathInvalid(e.message.clone())
    })?;
    std::fs::read_to_string(&target)
        .map_err(|e| OrchestratorError::ReadFailed(format!("{}：{e}", target.display())))
}

/// 应用单块 SEARCH/REPLACE 补丁，复用 commands::patch 的三档匹配（精确/归一化/忽略空白）。
fn apply_patch(
    root: &Path,
    rel: &str,
    search: &str,
    replace: &str,
) -> Result<(), OrchestratorError> {
    let original = read_file(root, rel)?;
    let blocks = vec![PatchBlock {
        search: search.to_string(),
        replace: replace.to_string(),
        index: 0,
    }];
    let result = apply_blocks(&original, &blocks);
    if !result.ok {
        let detail = result
            .failures
            .first()
            .map(|f| format!("[{}] {}", f.code, f.message))
            .unwrap_or_else(|| "补丁未命中".into());
        return Err(OrchestratorError::PatchFailed(detail));
    }
    // apply_blocks 纯函数返回的是修改后字符串；这里回写落盘
    let target = security::normalize_inside(root, rel)
        .map_err(|e| OrchestratorError::PathInvalid(e.message.clone()))?;
    std::fs::write(&target, &result.new_code)
        .map_err(|e| OrchestratorError::WriteFailed(format!("{}：{e}", target.display())))?;
    Ok(())
}

/// 执行一个动作（不编译、不计数，纯副作用）。返回是否结束及消息。
pub(crate) fn execute_action(
    root: &Path,
    action: &BrainAction,
) -> Result<Option<String>, OrchestratorError> {
    match action {
        BrainAction::WriteFile { path, content } => {
            write_file(root, path, content)?;
            Ok(None)
        }
        BrainAction::ApplyPatch {
            path,
            search,
            replace,
        } => {
            apply_patch(root, path, search, replace)?;
            Ok(None)
        }
        BrainAction::Finish { message } => Ok(Some(message.clone())),
    }
}

/// 动作名称（记录用）。
pub(crate) fn action_kind(action: &BrainAction) -> &'static str {
    match action {
        BrainAction::WriteFile { .. } => "write_file",
        BrainAction::ApplyPatch { .. } => "apply_patch",
        BrainAction::Finish { .. } => "finish",
    }
}

// ---------------------------------------------------------------------------
// 清洗 stderr：只保留含 error: 的行，封顶，去掉 note 噪音
// ---------------------------------------------------------------------------

/// 把 g++ 的 stderr 清洗成主脑可读的反馈（只留 `error:` 行，封顶 30 行）。
pub fn clean_stderr(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("error:") && !l.contains("note:"))
        .take(MAX_FEEDBACK_LINES)
        .collect();
    if lines.is_empty() {
        // 没有 error: 行（工具链缺失 / 启动失败等）：回传原文截断，避免空反馈让主脑无从下手
        let t = stderr.trim();
        if t.is_empty() {
            "g++ 编译失败，但未输出可识别的错误信息（可能是工具链缺失）".to_string()
        } else {
            t.chars().take(2000).collect()
        }
    } else {
        lines.join("\n")
    }
}

// ---------------------------------------------------------------------------
// 编译钩子：真实 g++ 实现（生产注入用）
// ---------------------------------------------------------------------------

/// 查找 g++.exe：内置安装记录 → 系统 MinGW（PATH）探测，找不到返回 None。
fn find_gpp() -> Option<PathBuf> {
    if let Ok(manifest) = crate::toolchain::Manifest::builtin() {
        if let Ok(p) = crate::toolchain::ToolchainManager::new().gpp_path("mingw64-cpp17", &manifest) {
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let g = dir.join("g++.exe");
            if g.is_file() {
                return Some(g);
            }
        }
    }
    None
}

/// 真实编译：对 src/ 下全部源文件执行 `g++ -std=c++17 -fsyntax-only`。
///
/// 采用语法门禁而非全量构建：聚焦「编译是否通过 + 带回错误」，不产出 exe，
/// 与 commands::syntax_check 的门禁范式一致，足够支撑主脑迭代修复闭环。
pub fn gpp_compile(root: &Path) -> CompileOutcome {
    let Some(gpp) = find_gpp() else {
        return CompileOutcome::new(false, "找不到 g++ 编译器（内置工具链缺失且 PATH 无 g++）");
    };
    let sources = security::collect_sources(root);
    if sources.is_empty() {
        return CompileOutcome::new(false, "没有可编译的 .cpp 源文件（src/ 下为空）");
    }
    let includes = security::collect_include_dirs(root);
    let mut cmd = std::process::Command::new(&gpp);
    cmd.args(["-std=c++17", "-fsyntax-only", "-finput-charset=UTF-8"]);
    for inc in &includes {
        cmd.arg("-I").arg(dunce::simplified(inc));
    }
    for src in &sources {
        cmd.arg(dunce::simplified(src));
    }
    cmd.current_dir(dunce::simplified(root));
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台黑框
    }
    match cmd.output() {
        Ok(out) => CompileOutcome::new(
            out.status.success(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        ),
        Err(e) => CompileOutcome::new(false, format!("g++ 启动失败：{e}")),
    }
}

/// 干净的全量编译：`g++ -std=c++17 -O2 -static ... <sources> -o <root>/out/<name>.exe`。
///
/// 与 cpp17.rs 主构建保持同一套「干净参数」，确保主脑产出的 exe 与正式构建行为一致：
///   - `-static` 全静态链接（纯标准库 / Win32 单文件场景，无 Qt 冲突）；
///   - `-static-libgcc -static-libstdc++` 兜底静态化运行时；
///   - `-finput-charset=UTF-8 -fexec-charset=UTF-8` 编码闭环（中文输出不乱码）；
///   - `-I src` 底线 + 全部头文件子目录（`src/core/math_utils.h` 也要能 #include）；
///   - 只收集 src/ 下 `.cpp` 源文件，**绝不追加任何 `-l` 库**（防 `-lbz2` 这类污染）。
///
/// 产物：`root/out/<product_name>.exe`（product_name 复用 `builder::product_name`）。
/// 成功时 `exe_path = Some(产物绝对路径)`；失败时 `stderr` 带回 g++ 输出供主脑修复。
pub fn gpp_build(root: &Path) -> CompileOutcome {
    let Some(gpp) = find_gpp() else {
        return CompileOutcome::new(false, "找不到 g++ 编译器（内置工具链缺失且 PATH 无 g++）");
    };
    let sources = security::collect_sources(root);
    if sources.is_empty() {
        return CompileOutcome::new(false, "没有可编译的 .cpp 源文件（src/ 下为空）");
    }
    let includes = security::collect_include_dirs(root);
    let out_dir = root.join("out");
    // 产物目录必须先建：ld 写 exe 时目录不存在会直接 "cannot open output file"
    if let Err(e) = std::fs::create_dir_all(&out_dir) {
        return CompileOutcome::new(false, format!("创建产物目录失败：{e}"));
    }
    let name = crate::builder::product_name(root);
    let out_exe = out_dir.join(format!("{name}.exe"));
    let mut cmd = std::process::Command::new(&gpp);
    cmd.args([
        "-std=c++17",
        "-O2",
        "-static",
        "-static-libgcc",
        "-static-libstdc++",
        "-finput-charset=UTF-8",
        "-fexec-charset=UTF-8",
    ]);
    for inc in &includes {
        cmd.arg("-I").arg(dunce::simplified(inc));
    }
    for src in &sources {
        cmd.arg(dunce::simplified(src));
    }
    cmd.arg("-o").arg(dunce::simplified(&out_exe));
    cmd.current_dir(dunce::simplified(root));
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台黑框
    }
    match cmd.output() {
        Ok(out) => {
            let ok = out.status.success();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            CompileOutcome {
                ok,
                stderr,
                exe_path: ok.then(|| out_exe.clone()),
            }
        }
        Err(e) => CompileOutcome::new(false, format!("g++ 启动失败：{e}")),
    }
}

// ---------------------------------------------------------------------------
// 主调度循环
// ---------------------------------------------------------------------------

/// 主脑调度循环。
///
/// `#[allow(dead_code)]`：生产 IPC 走单步 `orchestrator_step`（前端持有轮次计数）；
/// 本函数是完整的自驱动循环（内置轮次计数与熔断），供需要整循环语义的接入方使用。
///
/// - `first_text`：前端传来的第一轮大模型 API 返回文本；
/// - `compiler`：编译钩子（生产用 `gpp_compile`，测试用 Mock）；
/// - `model`：下一轮主脑调用（入参为清洗后的 stderr，返回新的 JSON 文本）；
/// - `max_turns`：轮次上限，超过熔断报 `MaxTurnsExceeded`。
///
/// 每执行完 write_file / apply_patch 自动触发一次编译：
///   - 编译通过 → 立即返回成功；
///   - 编译失败 → 清洗 stderr，作为下一轮主脑输入继续循环。
/// finish 动作直接返回成功。
#[allow(dead_code)]
pub fn run_loop(
    root: &Path,
    first_text: &str,
    max_turns: usize,
    compiler: &dyn Fn(&Path) -> CompileOutcome,
    model: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<LoopOutcome, OrchestratorError> {
    let mut text = first_text.to_string();
    let mut actions: Vec<ExecutedAction> = Vec::new();
    let mut turns = 0usize;

    while turns < max_turns {
        let action = parse_action(&text)?;

        // 动作名记录（finish 前先记 path 无意义，统一在匹配内推进）
        match &action {
            BrainAction::WriteFile { path, .. } | BrainAction::ApplyPatch { path, .. } => {
                actions.push(ExecutedAction {
                    kind: action_kind(&action).to_string(),
                    path: path.clone(),
                });
            }
            BrainAction::Finish { .. } => {}
        }

        if let Some(message) = execute_action(root, &action)? {
            // finish：任务完成
            return Ok(LoopOutcome {
                finished: true,
                turns_used: turns + 1,
                message,
                actions,
            });
        }

        // write_file / apply_patch 之后：自动触发一次编译
        let outcome = compiler(root);
        if outcome.ok {
            return Ok(LoopOutcome {
                finished: true,
                turns_used: turns + 1,
                message: "编译通过".into(),
                actions,
            });
        }

        // 编译失败：清洗 stderr → 下一轮主脑输入；增加轮次计数
        let feedback = clean_stderr(&outcome.stderr);
        text = model(&feedback).map_err(|e| OrchestratorError::ModelCall(e))?;
        turns += 1;
    }

    Err(OrchestratorError::MaxTurnsExceeded { turns: max_turns })
}

// ---------------------------------------------------------------------------
// 主脑协议构建循环（真实 g++，产出 exe + 逐动作日志）
// ---------------------------------------------------------------------------

/// 主脑协议构建的结果。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainBuildResult {
    /// 是否最终编译通过
    pub compile_ok: bool,
    /// 编译通过时 exe 的绝对路径
    pub exe_path: Option<PathBuf>,
    /// 逐动作日志：`[主脑动作] 写入 src/main.cpp -> [编译] 成功（...exe）`
    pub log: Vec<String>,
    pub actions: Vec<ExecutedAction>,
    /// 结束消息（finish.message 或「编译通过」）
    pub message: String,
}

/// 主脑协议自驱动循环（同步版）：用真实 `gpp_build` 编译，`model` 提供下一轮主脑文本。
///
/// 与 `run_loop` 的差异：
///   1. 编译用 `gpp_build`（产出 exe），而非 `gpp_compile`（仅语法门禁）；
///   2. 每次「动作 + 编译结果」合成一行日志（`[主脑动作] ... -> [编译] 成功/失败`），
///      供上层（brain.rs / IPC 命令）推送到前端开发者终端；
///   3. 返回值携带 `exe_path` 与完整动作记录，供「主脑架构成功」验收。
///
/// `model`：入参为清洗后的 stderr（`clean_stderr`），返回下一轮主脑 JSON 文本。
/// 生产异步侧（brain.rs `chat_stream`）用闭包桥接；测试侧注入 Mock。
#[allow(dead_code)]
pub fn brain_build(
    root: &Path,
    first_text: &str,
    max_turns: usize,
    model: &mut dyn FnMut(&str) -> Result<String, String>,
) -> Result<BrainBuildResult, OrchestratorError> {
    let mut text = first_text.to_string();
    let mut actions: Vec<ExecutedAction> = Vec::new();
    let mut log: Vec<String> = Vec::new();
    let mut turns = 0usize;

    while turns < max_turns {
        let action = parse_action(&text)?;
        let kind = action_kind(&action);
        let path = match &action {
            BrainAction::WriteFile { path, .. } | BrainAction::ApplyPatch { path, .. } => {
                path.clone()
            }
            BrainAction::Finish { .. } => String::new(),
        };
        actions.push(ExecutedAction {
            kind: kind.to_string(),
            path: path.clone(),
        });

        if let Some(message) = execute_action(root, &action)? {
            // finish：无编译步骤，直接结束
            log.push(format!("[主脑动作] {kind} -> [结束] {message}"));
            return Ok(BrainBuildResult {
                compile_ok: true,
                exe_path: None,
                log,
                actions,
                message,
            });
        }

        // write_file / apply_patch 之后：真实全量编译（产出 exe）
        let outcome = gpp_build(root);
        if outcome.ok {
            let exe_desc = outcome
                .exe_path
                .as_ref()
                .map(|p| format!("（{}）", p.display()))
                .unwrap_or_default();
            log.push(format!(
                "[主脑动作] {kind} {path} -> [编译] 成功{exe_desc}"
            ));
            return Ok(BrainBuildResult {
                compile_ok: true,
                exe_path: outcome.exe_path,
                log,
                actions,
                message: "编译通过".into(),
            });
        }

        // 编译失败：清洗 stderr → 下一轮主脑输入；记录失败日志
        let feedback = clean_stderr(&outcome.stderr);
        log.push(format!("[主脑动作] {kind} {path} -> [编译] 失败"));
        text = model(&feedback).map_err(|e| OrchestratorError::ModelCall(e))?;
        turns += 1;
    }

    Err(OrchestratorError::MaxTurnsExceeded { turns: max_turns })
}

/// 单步执行：接收大模型返回文本 → 解析动作 → 执行 → 触发一次 g++ 编译。
/// 返回动作记录、编译是否通过及清洗后的 stderr（供前端决定下一轮或交给主脑）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepOutcome {
    pub action: ExecutedAction,
    pub compile_ok: bool,
    /// 编译通过时为空
    pub feedback: String,
}

/// orchestrator_step(root, brainText) -> StepOutcome
///
/// 前端拿到主脑 JSON 文本后调用本命令；`feedback` 非空时说明编译失败，
/// 前端应把 feedback 交给主脑并再次调用，直到 `compile_ok` 或达到轮次上限
/// （轮次计数由前端持有，与 `DEFAULT_MAX_TURNS` 对齐）。
#[tauri::command]
pub fn orchestrator_step(
    root: String,
    brain_text: String,
) -> Result<StepOutcome, AppError> {
    let root = security::validate_project_root(&root)?;
    let action = parse_action(&brain_text)?;
    let kind = action_kind(&action).to_string();
    let path = match &action {
        BrainAction::WriteFile { path, .. }
        | BrainAction::ApplyPatch { path, .. } => path.clone(),
        BrainAction::Finish { .. } => String::new(),
    };
    if let Some(message) = execute_action(&root, &action)? {
        // finish：无编译步骤
        return Ok(StepOutcome {
            action: ExecutedAction { kind, path },
            compile_ok: true,
            feedback: message,
        });
    }
    let outcome = gpp_compile(&root);
    Ok(StepOutcome {
        action: ExecutedAction { kind, path },
        compile_ok: outcome.ok,
        feedback: if outcome.ok {
            String::new()
        } else {
            clean_stderr(&outcome.stderr)
        },
    })
}

// ---------------------------------------------------------------------------
// 单元测试（Mock 数据，不依赖真实 g++ / 网络）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "webtoexe-orch-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Mock 编译：固定返回 ok。
    fn ok_compiler() -> impl Fn(&Path) -> CompileOutcome {
        |_| CompileOutcome::new(true, "")
    }

    /// Mock 编译：固定返回失败 + 指定 stderr。
    fn fail_compiler(stderr: &'static str) -> impl Fn(&Path) -> CompileOutcome {
        move |_| CompileOutcome::new(false, stderr)
    }

    #[test]
    fn parse_write_file_action() {
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){}"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::WriteFile { path, content } => {
                assert_eq!(path, "src/main.cpp");
                assert_eq!(content, "int main(){}");
            }
            _ => panic!("应为 WriteFile"),
        }
    }

    #[test]
    fn parse_apply_patch_action() {
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "a();", "replace": "b();"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::ApplyPatch { path, search, replace } => {
                assert_eq!(path, "src/main.cpp");
                assert_eq!(search, "a();");
                assert_eq!(replace, "b();");
            }
            _ => panic!("应为 ApplyPatch"),
        }
    }

    #[test]
    fn parse_finish_action() {
        let text = r#"{"action": "finish", "message": "任务已完成"}"#;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::Finish { message } => assert_eq!(message, "任务已完成"),
            _ => panic!("应为 Finish"),
        }
    }

    #[test]
    fn extract_json_from_fenced_block() {
        let text = "好的，这是补丁：\n```json\n{\"action\": \"write_file\", \"path\": \"a.cpp\", \"content\": \"x\"}\n```\n请查收。";
        let json = extract_json(text).unwrap();
        let action = parse_action(json).unwrap();
        assert!(matches!(action, BrainAction::WriteFile { .. }));
    }

    #[test]
    fn extract_json_skips_string_braces() {
        // content 里含 { }，括号配对必须跳过字符串字面量
        let text = r#"{"action": "write_file", "path": "a.cpp", "content": "void f(){ int a = 1; }"}"#;
        let json = extract_json(text).unwrap();
        let action = parse_action(json).unwrap();
        match action {
            BrainAction::WriteFile { content, .. } => {
                assert!(content.contains("void f(){"));
            }
            _ => panic!("应为 WriteFile"),
        }
    }

    #[test]
    fn extract_json_rejects_no_json() {
        assert!(extract_json("没有 JSON 的普通文字").is_none());
    }

    // ---- Mock 数据：验证 write_file 能正确落盘 ----
    #[test]
    fn write_file_mock_lands_on_disk() {
        let dir = tmp_dir("write");
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"ok\" << std::endl; return 0; }\n"}"##;
        let action = parse_action(text).unwrap();
        execute_action(&dir, &action).unwrap();
        let written = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(written.contains("int main()"));
        assert!(written.contains("std::cout"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- Mock 数据：验证 apply_patch 能精准修改 ----
    #[test]
    fn apply_patch_mock_modifies_precisely() {
        let dir = tmp_dir("patch");
        // 先落盘一份带缩进的代码
        let original = "int main() {\n    int x = 1;\n    return 0;\n}\n";
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), original).unwrap();

        // 主脑发补丁：search 用不同缩进（2 空格 vs 文件里 4 空格），验证容忍缩进差异
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "  int x = 1;", "replace": "  int x = 42;"}"#;
        let action = parse_action(text).unwrap();
        execute_action(&dir, &action).unwrap();

        let after = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(after.contains("int x = 42;"), "应替换为 42：{after}");
        assert!(!after.contains("int x = 1;"), "不应再保留旧值：{after}");
        // 其余部分保持不变
        assert!(after.contains("int main() {"));
        assert!(after.contains("return 0;"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apply_patch_missing_search_fails() {
        let dir = tmp_dir("patchmiss");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), "int x = 1;\n").unwrap();
        let text = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "float y", "replace": "float z"}"#;
        let action = parse_action(text).unwrap();
        let err = execute_action(&dir, &action).unwrap_err();
        assert!(matches!(err, OrchestratorError::PatchFailed(_)));
        // 失败不应改动文件
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            "int x = 1;\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 完整循环：write_file + 编译通过 ----
    #[test]
    fn run_loop_write_then_compile_ok() {
        let dir = tmp_dir("loop-ok");
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main(){return 0;}"}"#;
        let compiler = ok_compiler();
        let mut model = |_fb: &str| -> Result<String, String> { unreachable!("编译通过不应再调主脑") };
        let outcome = run_loop(&dir, text, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.turns_used, 1);
        assert_eq!(outcome.actions.len(), 1);
        assert_eq!(outcome.actions[0].kind, "write_file");
        assert!(dir.join("src/main.cpp").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 完整循环：write_file 编译失败 → 主脑补丁 → 编译通过 ----
    #[test]
    fn run_loop_fail_then_patch_then_ok() {
        let dir = tmp_dir("loop-heal");
        let first = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main( {\n"}"#;
        let patch = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "int main( {", "replace": "int main() {"}"#;

        // 第一轮编译失败，第二轮编译通过（AtomicUsize 使闭包保持 Fn）
        let calls = AtomicUsize::new(0);
        let compiler = |_r: &Path| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                CompileOutcome::new(false, "main.cpp:1:6: error: expected ‘;’ before ‘}’ token\n")
            } else {
                CompileOutcome::new(true, "")
            }
        };
        let mut model = move |fb: &str| -> Result<String, String> {
            assert!(fb.contains("error:"), "清洗后的 stderr 应含 error: 行：{fb}");
            Ok(patch.to_string())
        };
        let outcome = run_loop(&dir, first, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.turns_used, 2);
        assert_eq!(outcome.actions.len(), 2);
        assert_eq!(outcome.actions[1].kind, "apply_patch");
        let after = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(after.contains("int main() {"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 熔断：max_turns 内一直失败 → MaxTurnsExceeded ----
    #[test]
    fn run_loop_max_turns_circuit_breaker() {
        let dir = tmp_dir("loop-fuse");
        let text = r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main( {"}"#;
        let compiler = fail_compiler("main.cpp:1:6: error: expected ‘;’ before ‘}’ token");
        // 主脑每轮都返回 write_file（总能执行成功），编译却持续失败 → 循环必须走到 max_turns 熔断
        let mut model = |_fb: &str| -> Result<String, String> {
            Ok(r#"{"action": "write_file", "path": "src/main.cpp", "content": "int main() {"}"#.to_string())
        };
        let err = run_loop(&dir, text, 3, &compiler, &mut model).unwrap_err();
        match err {
            OrchestratorError::MaxTurnsExceeded { turns } => assert_eq!(turns, 3),
            other => panic!("应为熔断错误，实际 {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- finish 动作直接结束 ----
    #[test]
    fn run_loop_finish_immediately() {
        let dir = tmp_dir("loop-finish");
        let text = r#"{"action": "finish", "message": "任务已完成"}"#;
        let compiler = ok_compiler();
        let mut model = |_fb: &str| -> Result<String, String> { unreachable!("finish 不应再调主脑") };
        let outcome = run_loop(&dir, text, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert!(outcome.finished);
        assert_eq!(outcome.message, "任务已完成");
        assert_eq!(outcome.actions.len(), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- clean_stderr：只留 error: 行，去掉 note ----
    #[test]
    fn clean_stderr_keeps_errors_drops_notes() {
        let raw = "main.cpp:1:1: error: expected ‘;’\n main.cpp:1:1: note: something\nmain.cpp:2:2: error: undeclared\n";
        let cleaned = clean_stderr(raw);
        assert!(cleaned.contains("error: expected ‘;’"));
        assert!(cleaned.contains("error: undeclared"));
        assert!(!cleaned.contains("note:"));
    }

    // ---- 循环内轮次计数递增 ----
    #[test]
    fn run_loop_turn_counter_increments() {
        let dir = tmp_dir("loop-count");
        let first = r#"{"action": "write_file", "path": "src/main.cpp", "content": "x"}"#;
        let patch = r#"{"action": "apply_patch", "path": "src/main.cpp", "search": "x", "replace": "y"}"#;
        let counter = AtomicUsize::new(0);
        let compiler = |_r: &Path| {
            let n = counter.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                CompileOutcome::new(false, "error: e1")
            } else {
                CompileOutcome::new(true, "")
            }
        };
        let mut model = |_fb: &str| -> Result<String, String> { Ok(patch.to_string()) };
        let outcome = run_loop(&dir, first, DEFAULT_MAX_TURNS, &compiler, &mut model).unwrap();
        assert_eq!(outcome.turns_used, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 真实案例：解析用户提供的标准 write_file JSON ----
    #[test]
    fn parse_real_case_include_iostream() {
        // 与用户提供的真实主脑返回一致：path=src/main.cpp，content 含 #include <iostream>
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"主脑协议成功\" << std::endl; return 0; }\n"}"##;
        let action = parse_action(text).unwrap();
        match action {
            BrainAction::WriteFile { path, content } => {
                assert_eq!(path, "src/main.cpp");
                assert!(content.contains("#include <iostream>"));
                assert!(content.contains("int main()"));
            }
            other => panic!("应为 WriteFile，实际 {other:?}"),
        }
    }

    // ---- 真实案例集成：写入 src/main.cpp → 真实 g++ 编译 → 产出 exe ----
    // 这是「主脑架构彻底成功」的验收点：只要本机有 g++，就必须跑通。
    // 工具链缺失时跳过（CI / 无 MinGW 环境不阻塞 cargo test）。
    #[test]
    fn brain_build_real_case_compiles_exe() {
        let Some(_gpp) = find_gpp() else {
            eprintln!("[skip] 本机无 g++，跳过真实编译集成测试");
            return;
        };
        let dir = tmp_dir("realcase");
        let text = r##"{"action": "write_file", "path": "src/main.cpp", "content": "#include <iostream>\nint main() { std::cout << \"主脑协议成功\" << std::endl; return 0; }\n"}"##;
        let mut model = |_fb: &str| -> Result<String, String> {
            unreachable!("编译通过不应再调主脑")
        };
        let result = brain_build(&dir, text, DEFAULT_MAX_TURNS, &mut model)
            .expect("真实案例应构建成功");
        assert!(result.compile_ok);
        // 源码已写入
        let written = std::fs::read_to_string(dir.join("src/main.cpp")).unwrap();
        assert!(written.contains("#include <iostream>"));
        assert!(written.contains("主脑协议成功"));
        // exe 已产出
        let exe = result
            .exe_path
            .clone()
            .expect("编译通过应产出 exe");
        assert!(exe.is_file(), "exe 应存在：{}", exe.display());
        // 日志含 [编译] 成功
        assert!(
            result.log.iter().any(|l| l.contains("[编译] 成功")),
            "日志应含 [编译] 成功：{:?}",
            result.log
        );
        // 产物命名符合 product_name 约定
        let name = crate::builder::product_name(&dir);
        assert_eq!(exe.file_name().unwrap().to_string_lossy(), format!("{name}.exe"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 真实失败案例：坏 JSON 不崩溃，统一映射 AI_PROTOCOL_ERROR ----
    #[test]
    fn malformed_json_maps_to_protocol_error() {
        // 少括号：无法解析 → 不应 panic，而应带码返回
        let err = parse_action(r#"{"action": "write_file", "path": "src/main.cpp", "content": "int x = 1;"#)
            .unwrap_err();
        let app_err = AppError::from(err);
        assert_eq!(app_err.code, "AI_PROTOCOL_ERROR");
    }

    // ---- 畸形输入：```json 代码块 + 中文引号 + 尾随逗号 → 仍能解析 ----
    #[test]
    fn sanitize_recovers_markdown_and_curly_quotes() {
        // 主脑偶发输出：```json 围栏 + 中文引号 + 对象末尾多余逗号
        let text = "好的：\n```json\n{\u{201C}action\u{201D}: \"write_file\", \"path\": \"src/main.cpp\", \"content\": \"int main(){return 0;}\",}\n```\n请查收。";
        let action = parse_action(text).unwrap();
        assert!(matches!(action, BrainAction::WriteFile { .. }));
    }

    // ---- build_brain_user_prompt：首轮无反馈 / 后续带 stderr ----
    #[test]
    fn brain_user_prompt_first_round_and_feedback() {
        let first = build_brain_user_prompt("写一个贪吃蛇", None);
        assert!(first.contains("写一个贪吃蛇"));
        assert!(first.contains("write_file"));
        let second = build_brain_user_prompt("写一个贪吃蛇", Some("main.cpp:3:5: error: ‘x’ was not declared"));
        assert!(second.contains("g++ 编译失败"));
        assert!(second.contains("error: ‘x’"));
    }
}
