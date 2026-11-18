//! 崩溃诊断闭环（抄自 Omarchy 的 "Make sense of a crash"）：
//! 当平台自身 / 插件子进程 / MCP 服务器 / 目标程序发生异常时，把散乱的 stderr、
//! 退出码、上下文收敛成结构化「崩溃报告」，再生成一段只读诊断指令交给 agent 分析
//! ——失败路径从「一堆十六进制墙」变成「通向 agent」。
//!
//! 边界（对齐 Omarchy 的爆炸半径原则）：
//! - 本模块 **只读分析**：生成诊断 prompt、发事件；绝不自动改代码 / 改配置 / 上报外网；
//! - 是否修复、是否上报由用户在 agent 对话里决定（平台已有的安全网关继续生效）；
//! - 诊断走开发者网关（外脑对话），不进写盘 / 编译流水线。

use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// 崩溃来源。覆盖 Omarchy 盯的「进程崩溃」在平台里的四种对应形态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CrashSource {
    /// 平台 Rust 内核 panic（对应 systemd-coredump 抓到的自身崩溃）
    Kernel,
    /// 插件子进程崩溃（plugin_runtime 的 "crashed" 状态）
    Plugin,
    /// MCP 服务器 spawn / 握手失败
    Mcp,
    /// 用户构建出的目标程序运行时崩溃（秒退 / 非零退出）
    Target,
}

impl CrashSource {
    fn as_str(self) -> &'static str {
        match self {
            CrashSource::Kernel => "平台内核",
            CrashSource::Plugin => "插件进程",
            CrashSource::Mcp => "MCP 服务器",
            CrashSource::Target => "目标程序",
        }
    }
}

/// 结构化崩溃报告：前端监听 `crash://detected` 拿到它，再组装诊断指令。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashReport {
    pub source: CrashSource,
    /// 崩溃主体名（插件 id / MCP 命令 / 目标程序名）
    pub subject: String,
    /// 退出码（抓不到用 None）
    pub exit_code: Option<i32>,
    /// 原始 stderr /  panic 消息尾部（已截断）
    pub stderr_tail: String,
    /// 附加上下文（命令、工作目录、最近一次动作等）
    pub context: String,
    /// 毫秒时间戳
    pub ts: i64,
}

impl CrashReport {
    pub fn new(source: CrashSource, subject: impl Into<String>) -> Self {
        Self {
            source,
            subject: subject.into(),
            exit_code: None,
            stderr_tail: String::new(),
            context: String::new(),
            ts: now_ms(),
        }
    }

    /// stderr 只留尾部：崩溃原因总在最后几行（栈底 / SyntaxError），
    /// 前半段是无关启动日志，整段塞给模型只会稀释注意力、烧 token。
    pub fn with_stderr_tail(mut self, stderr: &str, max_chars: usize) -> Self {
        let chars: Vec<char> = stderr.trim().chars().collect();
        let take = max_chars.min(chars.len());
        let tail: String = chars[chars.len() - take..].iter().collect();
        self.stderr_tail = tail;
        self
    }

    pub fn with_context(mut self, ctx: impl Into<String>) -> Self {
        self.context = ctx.into();
        self
    }

    pub fn with_exit_code(mut self, code: i32) -> Self {
        self.exit_code = Some(code);
        self
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 崩溃分类：给诊断 prompt 一个明确的排查方向，而不是让模型从零猜。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashKind {
    MissingDependency, // 缺模块 / 缺库 / ENOENT
    SyntaxOrStartup,   // SyntaxError / 启动即退出 / 未回握手
    Timeout,           // 握手超时 / 无响应
    Permission,        // 拒绝访问 / EACCES / 杀软拦截
    Panic,             // Rust panic / 段错误
    Unknown,
}

impl CrashKind {
    fn as_str(self) -> &'static str {
        match self {
            CrashKind::MissingDependency => "依赖缺失",
            CrashKind::SyntaxOrStartup => "语法 / 启动失败",
            CrashKind::Timeout => "超时 / 无响应",
            CrashKind::Permission => "权限 / 拦截",
            CrashKind::Panic => "内核崩溃 / panic",
            CrashKind::Unknown => "未知",
        }
    }

    /// 排查提示：按类别给 agent 一条可执行的下一步。
    fn hint(self) -> &'static str {
        match self {
            CrashKind::MissingDependency =>
                "先确认依赖是否安装、PATH / NODE_PATH 是否包含它；缺包则说明安装命令与运行环境不匹配。",
            CrashKind::SyntaxOrStartup =>
                "先看 stderr 首条 SyntaxError / 路径错误；确认启动命令、入口文件、Node/Python 版本是否匹配。",
            CrashKind::Timeout =>
                "区分「进程卡住」与「根本没启动」；检查是否等待外部网络 / 输入，握手协议是否对齐。",
            CrashKind::Permission =>
                "检查文件/端口权限与杀软拦截；不要盲目提权，优先给出用户可确认的最小授权方案。",
            CrashKind::Panic =>
                "从 panic 消息与栈回溯定位首个 unwrap/expect；区分代码 bug 与环境假设失败。",
            CrashKind::Unknown =>
                "只依据现有证据给结论，不要臆测；证据不足时明确列出还需哪些日志。",
        }
    }
}

/// 分类规则（顺序敏感：先判最具体的模式）。纯函数，便于单测。
pub fn classify_crash(text: &str) -> CrashKind {
    let t = text.to_ascii_lowercase();
    if t.contains("panic") || t.contains("segmentation fault") || t.contains("segfault") || t.contains("0xc0000005") {
        CrashKind::Panic
    } else if t.contains("cannot find module")
        || t.contains("module_not_found")
        || t.contains("enoent")
        || t.contains("no such file")
        || t.contains("cannot find -l")
        || t.contains("not found")
    {
        CrashKind::MissingDependency
    } else if t.contains("syntaxerror")
        || t.contains("unexpected token")
        || t.contains("提前退出")
        || t.contains("未回握手")
        || t.contains("spawn ")
    {
        CrashKind::SyntaxOrStartup
    } else if t.contains("timeout") || t.contains("超时") || t.contains("无响应") || t.contains("timed out") {
        CrashKind::Timeout
    } else if t.contains("eacces") || t.contains("permission denied") || t.contains("拒绝访问") || t.contains("access is denied") {
        CrashKind::Permission
    } else {
        CrashKind::Unknown
    }
}

/// 生成给 agent 的只读诊断指令（核心价值：把失败路径变成 agent 任务）。
/// 用中文、结构固定、明确「先诊断后动手」，并限定只依据证据说话。
pub fn build_diagnosis_prompt(report: &CrashReport) -> String {
    let kind = classify_crash(&format!(
        "{} {} {}",
        report.stderr_tail, report.context, report.subject
    ));
    let exit = report
        .exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "未知".to_string());
    let mut lines = vec![
        "【崩溃诊断任务 · 只读分析】平台捕获到一次异常，请依据下面的结构化报告判断根因。".to_string(),
        format!("- 来源：{}", report.source.as_str()),
        format!("- 主体：{}", report.subject),
        format!("- 退出码：{exit}"),
        format!("- 初步分类：{}", kind.as_str()),
        String::new(),
        "【原始输出尾部】".to_string(),
        if report.stderr_tail.trim().is_empty() {
            "（无 stderr，可能进程被强杀或输出未捕获）".to_string()
        } else {
            report.stderr_tail.clone()
        },
    ];
    if !report.context.trim().is_empty() {
        lines.push(String::new());
        lines.push("【上下文】".to_string());
        lines.push(report.context.clone());
    }
    lines.push(String::new());
    lines.push("【排查方向】".to_string());
    lines.push(kind.hint().to_string());
    lines.push(String::new());
    lines.push(
        "【要求】先用一两句话给出最可能的根因与证据；再给最小修复建议。"
            .to_string(),
    );
    lines.push(
        "不要直接改代码或配置——先说明你打算改什么、为什么，等我确认。证据不足时明确列出还需哪些日志。"
            .to_string(),
    );
    lines.join("\n")
}

/// 发 `crash://detected` 事件：前端 crashCopilot 监听后弹出「点一下派 agent 诊断」的入口。
/// 由内核/插件层在捕获崩溃时调用（当前前端也可经 report_crash 命令主动上报）。
#[allow(dead_code)]
pub fn emit_crash(app: &tauri::AppHandle, report: &CrashReport) {
    let _ = app.emit("crash://detected", report);
}

/// 前端可主动上报一次崩溃（插件 / MCP / 目标程序由前端侧观测到的异常）。
#[tauri::command]
pub async fn report_crash(report: CrashReport) -> Result<String, crate::error::AppError> {
    Ok(build_diagnosis_prompt(&report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_common_crashes() {
        assert_eq!(classify_crash("Error: Cannot find module 'foo'"), CrashKind::MissingDependency);
        assert_eq!(classify_crash("SyntaxError: Unexpected token }"), CrashKind::SyntaxOrStartup);
        assert_eq!(classify_crash("握手超时（5s 无响应）"), CrashKind::Timeout);
        assert_eq!(classify_crash("thread 'main' panicked at src/lib.rs:42"), CrashKind::Panic);
        assert_eq!(classify_crash("Access is denied"), CrashKind::Permission);
        assert_eq!(classify_crash("something odd happened"), CrashKind::Unknown);
    }

    #[test]
    fn stderr_keeps_only_tail() {
        let long: String = (0..1000).map(|i| format!("L{i}\n")).collect();
        let r = CrashReport::new(CrashSource::Plugin, "p")
            .with_stderr_tail(&long, 50);
        assert!(r.stderr_tail.chars().count() <= 50);
        assert!(r.stderr_tail.contains("L999"));
        assert!(!r.stderr_tail.contains("L0\n"));
    }

    #[test]
    fn diagnosis_prompt_is_structured_and_readonly() {
        let r = CrashReport::new(CrashSource::Mcp, "graphify-mcp")
            .with_stderr_tail("Error: Cannot find module 'uv'\nENOENT", 500)
            .with_context("command=graphify-mcp")
            .with_exit_code(1);
        let p = build_diagnosis_prompt(&r);
        assert!(p.contains("崩溃诊断任务"));
        assert!(p.contains("依赖缺失"));
        assert!(p.contains("graphify-mcp"));
        assert!(p.contains("Cannot find module"));
        assert!(p.contains("不要直接改代码或配置"));
        assert!(p.contains("退出码：1"));
    }
}
