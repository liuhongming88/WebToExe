//! 结构化工具错误（与前端 `app/src/stores/toolError.ts` 一一对应）。
//!
//! 目的：给主脑一份「可判定」的失败信息，而不是一大段原始 stderr。
//! 字段刻意保持最小：
//!   code     —— 稳定错误码，前端/模型据此决定分支，不靠文案匹配；
//!   message  —— 一句话人话描述（不含换行堆砌）；
//!   context  —— 定位信息：文件 / 行 / 列 / 修复建议 / 原始输出兜底。
//!
//! 序列化形状：
//! ```json
//! { "code": "COMPILE_ERROR", "message": "src/main.cpp:12:5 ...",
//!   "context": { "file": "src/main.cpp", "line": 12, "column": 5,
//!                "suggestion": "缺少分号：...", "raw": "..." } }
//! ```

use serde::{Deserialize, Serialize};

/// 工具错误上下文：只放「能直接指导修复」的字段。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolErrorContext {
    /// 出错文件（项目内相对路径优先）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// 行号（1 基）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// 列号（1 基）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    /// 修复建议（一句话，可直接执行的方向）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    /// 原始输出（已截断）：结构化信息不足时的兜底
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

/// 统一工具错误载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<ToolErrorContext>,
}

/// 原始输出保留上限（够定位，不撑爆上下文）
const RAW_LIMIT: usize = 2000;

impl ToolError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            context: None,
        }
    }

    pub fn with_context(mut self, ctx: ToolErrorContext) -> Self {
        self.context = Some(ctx);
        self
    }

    /// 序列化为 JSON 字符串（工具返回给模型的形状）。
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            format!("{{\"code\":\"{}\",\"message\":\"序列化失败\"}}", self.code)
        })
    }
}

/// 一条已解析的编译器诊断。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompilerDiagnostic {
    pub file: Option<String>,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub severity: String,
    pub message: String,
    pub suggestion: Option<String>,
}

/// 常见编译错误的修复建议（只写「一眼能定」的模式，拿不准就不给，避免误导）。
fn suggest_fix(message: &str) -> Option<&'static str> {
    let rules: &[(&str, &str)] = &[
        ("was not declared in this scope", "标识符未声明：检查拼写、是否漏了 #include 或提前声明；变量在作用域外使用需调整声明位置。"),
        ("undeclared identifier", "标识符未声明：检查拼写、是否漏了 #include 或提前声明。"),
        ("expected ';'", "缺少分号：给上一行语句补 `;`（结构体/类定义结尾的大括号后也要分号）。"),
        ("expected '}'", "大括号不配平：检查函数/if/for 的 `{}` 是否成对，或输出被截断。"),
        ("No such file or directory", "头文件缺失：确认 #include 路径拼写；平台仅支持标准库与 Win32 API，禁止第三方图形库。"),
        ("is not a member of", "成员/命名空间不存在：确认命名空间（如 std::）与类成员名，必要时补 #include。"),
        ("undefined reference to", "链接阶段缺少实现：函数只声明未定义，或漏了对应的 .cpp / 链接库。"),
        ("cannot convert", "类型不匹配：显式类型转换或改用正确类型的变量/参数。"),
        ("redefinition of", "重复定义：同一符号被定义两次，改用头文件声明 + 单处定义。"),
        ("missing terminating", "字符串/字符字面量未闭合：检查引号与转义（Windows 路径要写成 \\\\）。"),
    ];
    rules
        .iter()
        .find(|(needle, _)| message.contains(needle))
        .map(|(_, hint)| *hint)
}

/// 解析编译器输出为结构化诊断（g++ / clang / MSVC 三套主流格式）。
///
/// 解析不出来就返回空数组 —— 由调用方决定是否退回原始输出，绝不硬编造位置。
pub fn parse_compiler_diagnostics(output: &str) -> Vec<CompilerDiagnostic> {
    let mut out = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // g++ / clang: path:line:col: error: msg
        if let Some((file, line_no, col, sev, msg)) = split_gcc_style(line) {
            out.push(CompilerDiagnostic {
                file: Some(file),
                line: Some(line_no),
                column: col,
                severity: sev.to_string(),
                suggestion: suggest_fix(msg).map(str::to_string),
                message: msg.to_string(),
            });
            continue;
        }
        // MSVC: path(line,col): error C1234: msg
        if let Some((file, line_no, col, sev, msg)) = split_msvc_style(line) {
            out.push(CompilerDiagnostic {
                file: Some(file),
                line: Some(line_no),
                column: col,
                severity: sev.to_string(),
                suggestion: suggest_fix(msg).map(str::to_string),
                message: msg.to_string(),
            });
        }
    }
    out
}

/// `path:line[:col]: error|fatal error|warning: msg`
fn split_gcc_style(s: &str) -> Option<(String, u32, Option<u32>, &'static str, &str)> {
    let sev_at = ["fatal error", "error", "warning"]
        .iter()
        .find_map(|k| s.find(&format!(": {k}:")).map(|i| (i, *k)))?;
    let (head, rest) = s.split_at(sev_at.0);
    let msg = rest
        .splitn(2, ": ")
        .nth(1)
        .or_else(|| rest.strip_prefix(": "))?
        .trim();
    // head 形如 path:12:5 或 path:12
    let mut parts = head.rsplitn(3, ':');
    let last = parts.next()?;
    let mid = parts.next();
    let first = parts.next();
    let (line, col, file) = match (first, mid) {
        (Some(f), Some(m)) => (m.parse::<u32>().ok()?, last.parse::<u32>().ok(), f),
        (None, Some(f)) => (last.parse::<u32>().ok()?, None, f),
        _ => return None,
    };
    let sev = match sev_at.1 {
        "fatal error" => "fatal",
        "warning" => "warning",
        _ => "error",
    };
    Some((file.trim().to_string(), line, col, sev, msg))
}

/// `path(line[,col]): error C1234: msg`
fn split_msvc_style(s: &str) -> Option<(String, u32, Option<u32>, &'static str, &str)> {
    let pos = s.find("): ")?;
    let (head, rest) = s.split_at(pos);
    let open = head.rfind('(')?;
    let file = head[..open].trim().to_string();
    let nums = &head[open + 1..];
    let mut it = nums.split(',');
    let line = it.next()?.trim().parse::<u32>().ok()?;
    let col = it.next().and_then(|c| c.trim().parse::<u32>().ok());
    let rest = rest[3..].trim();
    let (sev, msg) = if let Some(m) = rest.strip_prefix("fatal error") {
        ("fatal", m)
    } else if let Some(m) = rest.strip_prefix("error") {
        ("error", m)
    } else if let Some(m) = rest.strip_prefix("warning") {
        ("warning", m)
    } else {
        return None;
    };
    // 去掉错误码（C1234 / LNK2019）
    let msg = msg.trim_start_matches(|c: char| c.is_ascii_alphanumeric()).trim();
    let msg = msg.trim_start_matches(':').trim();
    Some((file, line, col, sev, msg))
}

/// 把一次构建失败包装成结构化 ToolError。
pub fn build_failure(stderr: &str, fallback_code: Option<&str>) -> ToolError {
    let diags = parse_compiler_diagnostics(stderr);
    let first = diags
        .iter()
        .find(|d| d.severity != "warning")
        .or_else(|| diags.first());
    let raw = if stderr.trim().is_empty() {
        None
    } else {
        Some(stderr.chars().take(RAW_LIMIT).collect::<String>())
    };
    match first {
        Some(d) => {
            let loc = format!(
                "{}:{}{}",
                d.file.as_deref().unwrap_or("源码"),
                d.line.map(|n| n.to_string()).unwrap_or_else(|| "?".into()),
                d.column.map(|c| format!(":{c}")).unwrap_or_default()
            );
            ToolError::new("COMPILE_ERROR", format!("{loc} {}", d.message))
                .with_context(ToolErrorContext {
                    file: d.file.clone(),
                    line: d.line,
                    column: d.column,
                    suggestion: d
                        .suggestion
                        .clone()
                        .or_else(|| Some("按 error 信息定点修改对应文件与行；不要在错误信息不明确时重复构建。".into())),
                    // 已解析出诊断时不再回灌原始 stderr：结构本身就够定位，
                    // 再带 raw 只会「两份信息翻倍 Token」（A/B 实测单错误 147 → 352 字符）。
                    raw: None,
                })
                .tap_code(fallback_code)
        }
        None => ToolError::new(
            "COMPILE_ERROR",
            stderr.lines().find(|l| !l.trim().is_empty())
                .unwrap_or("构建失败")
                .chars()
                .take(400)
                .collect::<String>(),
        )
        .with_context(ToolErrorContext {
            suggestion: Some("查看 context.raw 定位首个错误；不要在错误信息不明确时重复构建。".into()),
            raw,
            ..Default::default()
        })
        .tap_code(fallback_code),
    }
}

impl ToolError {
    /// 仅在未解析出诊断时用底层构建码做补充说明（保持 code 稳定为 COMPILE_ERROR）
    fn tap_code(mut self, fallback: Option<&str>) -> Self {
        if let Some(f) = fallback {
            if !f.is_empty() {
                self.message = format!("{}（构建码 {f}）", self.message);
            }
        }
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gcc_error_with_position() {
        let stderr = "src/main.cpp:12:5: error: 'x' was not declared in this scope\n";
        let d = parse_compiler_diagnostics(stderr);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].file.as_deref(), Some("src/main.cpp"));
        assert_eq!(d[0].line, Some(12));
        assert_eq!(d[0].column, Some(5));
        assert!(d[0].suggestion.as_deref().unwrap_or("").contains("未声明"));
    }

    #[test]
    fn parses_gcc_error_without_column() {
        let d = parse_compiler_diagnostics("main.cpp:7: error: expected ';' before '}' token");
        assert_eq!(d[0].line, Some(7));
        assert_eq!(d[0].column, None);
        assert!(d[0].suggestion.as_deref().unwrap_or("").contains("分号"));
    }

    #[test]
    fn parses_msvc_error() {
        let d = parse_compiler_diagnostics("main.cpp(9,3): error C2065: 'x': undeclared identifier");
        assert_eq!(d[0].file.as_deref(), Some("main.cpp"));
        assert_eq!(d[0].line, Some(9));
        assert_eq!(d[0].column, Some(3));
        assert!(d[0].message.contains("undeclared identifier"));
    }

    #[test]
    fn ignores_linker_noise_and_blank_lines() {
        assert!(parse_compiler_diagnostics("\n\ncollect2.exe: error: ld returned 1 exit status\n").is_empty());
    }

    #[test]
    fn build_failure_picks_first_error_and_drops_raw_when_located() {
        let stderr = "warning: unused variable 'a'\nsrc/a.cpp:3:1: error: expected '}'\ncollect2: error: ld returned 1";
        let e = build_failure(stderr, Some("BUILD_FAILED"));
        assert_eq!(e.code, "COMPILE_ERROR");
        let ctx = e.context.expect("必须有 context");
        assert_eq!(ctx.file.as_deref(), Some("src/a.cpp"));
        assert_eq!(ctx.line, Some(3));
        // 已定位 → 不再重复带原始 stderr（否则载荷翻倍）
        assert!(ctx.raw.is_none());
        assert!(e.message.contains("构建码 BUILD_FAILED"));
    }

    #[test]
    fn unstructured_failure_still_structured_error() {
        let e = build_failure("ninja: build stopped: subcommand failed.", None);
        assert_eq!(e.code, "COMPILE_ERROR");
        assert!(e.context.is_some());
        assert!(e.message.contains("ninja"));
    }

    #[test]
    fn serializes_to_wire_shape() {
        let e = build_failure("src/m.cpp:1:1: error: expected ';'", None);
        let v: serde_json::Value = serde_json::from_str(&e.to_json()).unwrap();
        assert_eq!(v["code"], "COMPILE_ERROR");
        assert_eq!(v["context"]["line"], 1);
        assert!(v["context"]["suggestion"].as_str().is_some());
    }
}

/// A/B 对照实验（真实编译器 + 真实模型，默认忽略）。
///
/// 跑法：
/// `cargo test --lib structured_vs_raw_ab -- --ignored --nocapture`
///
/// 题目固定（少一个分号），两组唯一变量是「回灌给模型的错误形态」：
/// - raw：g++ 原始 stderr
/// - structured：ToolError JSON（code + file/line + suggestion）
/// 指标：① 反馈载荷字符数（确定性，不受模型影响）② 修好所需轮次（上限 3）。
#[cfg(test)]
mod ab_network {
    use super::*;
    use crate::gateway::{gateway_token, start_server_with_limits};
    use serde_json::{json, Value};
    use std::process::Command;

    /// 少一个分号的源码：g++ 会给出 `expected ';' before '<<' token` 这类经典错误
    const BUGGY: &str = "```cpp\n#include <iostream>\n\nint main() {\n    int x = 1\n    std::cout << x << std::endl;\n    return 0;\n}\n```\n";

    const SYS: &str = "你是 C++ 工程师。只输出修复后的完整源码，放在 ```cpp 代码块中，禁止解释。";

    fn compile(dir: &std::path::Path) -> Result<(), String> {
        let out = Command::new("g++")
            .args(["-std=c++17", "-fsyntax-only", "main.cpp"])
            .current_dir(dir)
            .output()
            .map_err(|e| format!("无法启动 g++：{e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).to_string())
        }
    }

    /// 噪声场景：漏 include 触发级联报错（真实工程里最常见的「stderr 爆炸」）
    const NOISY: &str = "#include <iostream>\n\nint main() {\n    std::vector<std::string> v;\n    std::map<int, int> m;\n    v.push_back(m[1]\n    return 0;\n}\n";

    /// 同一份真实 stderr，两种回灌形态的载荷对比（确定性，不依赖模型）
    fn measure_payload(name: &str, dir: &std::path::Path, src: &str) {
        std::fs::write(dir.join("main.cpp"), src).unwrap();
        let Err(stderr) = compile(dir) else {
            eprintln!("[AB] {name}：示例未编译失败，跳过");
            return;
        };
        let structured = build_failure(&stderr, None).to_json();
        let raw_n = stderr.chars().count() as i64;
        let st_n = structured.chars().count() as i64;
        eprintln!(
            "[AB] {name}：raw {raw_n} 字符 vs structured {st_n} 字符（差值 {:+}，stderr 行数 {}）",
            raw_n - st_n,
            stderr.lines().filter(|l| !l.trim().is_empty()).count()
        );
    }

    fn extract_cpp(text: &str) -> Option<String> {
        let start = text.find("```cpp")? + 6;
        let rest = &text[start..];
        let end = rest.find("```")?;
        Some(rest[..end].trim().to_string())
    }

    async fn ask_fix(client: &reqwest::Client, port: u16, source: &str, feedback: &str) -> Option<String> {
        let body = json!({
            "model": "auto",
            "stream": false,
            "max_tokens": 4000,
            "messages": [
                { "role": "system", "content": SYS },
                { "role": "user", "content": format!(
                    "```cpp\n{source}\n```\n\n编译报错如下：\n{feedback}\n\n请修复并输出完整源码。"
                ) }
            ]
        });
        let resp = client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .bearer_auth(gateway_token())
            .json(&body)
            .send()
            .await
            .ok()?;
        let json: Value = resp.json().await.ok()?;
        let text = json["choices"][0]["message"]["content"].as_str().unwrap_or("");
        let got = extract_cpp(text);
        if got.is_none() {
            // 说明为什么没拿到代码：思考模型常把预算烧在推理上（finish_reason=length）
            eprintln!(
                "[AB] 未取到代码块：finish_reason={} content={} 字符",
                json["choices"][0]["finish_reason"].as_str().unwrap_or("?"),
                text.chars().count()
            );
        }
        got
    }

    /// 跑一组：返回 (修好所需轮次, 每组状态说明)
    async fn run_group(
        client: &reqwest::Client,
        port: u16,
        dir: &std::path::Path,
        structured: bool,
        src: &str,
    ) -> (usize, Vec<String>) {
        let mut log = Vec::new();
        let mut current = src.to_string();
        std::fs::write(dir.join("main.cpp"), src).unwrap();
        let mut stderr = compile(dir).err().unwrap_or_default();
        log.push(format!("初始 stderr {} 字符", stderr.chars().count()));
        for round in 1..=3 {
            let feedback = if structured {
                build_failure(&stderr, None).to_json()
            } else {
                stderr.clone()
            };
            log.push(format!(
                "第 {round} 轮：反馈 {} 字符（{}）",
                feedback.chars().count(),
                if structured { "structured" } else { "raw" }
            ));
            let Some(code) = ask_fix(client, port, &current, &feedback).await else {
                log.push("模型未返回代码块".into());
                continue;
            };
            current = code.clone();
            std::fs::write(dir.join("main.cpp"), &code).unwrap();
            match compile(dir) {
                Ok(()) => {
                    log.push(format!("第 {round} 轮编译通过"));
                    return (round, log);
                }
                Err(e) => {
                    stderr = e;
                    let first = stderr.lines().find(|l| l.contains("error")).unwrap_or("").to_string();
                    log.push(format!("第 {round} 轮仍失败：{}", first.chars().take(120).collect::<String>()));
                }
            }
        }
        (usize::MAX, log)
    }

    fn strip_fence(s: &str) -> String {
        s.trim()
            .trim_start_matches("```cpp")
            .trim_end_matches("```")
            .trim()
            .to_string()
    }

    #[tokio::test]
    #[ignore = "requires-toolchain: 真实编译器 + 外网模型，手动执行：cargo test --lib structured_vs_raw_ab -- --ignored --nocapture"]
    async fn structured_vs_raw_ab() {
        let port = 18901u16;
        if start_server_with_limits(port, port, Some((100, 500_000)))
            .await
            .is_err()
        {
            eprintln!("端口 {port} 被占用，跳过 A/B");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        let base = std::env::temp_dir().join("wte_ab");
        let dir_raw = base.join("raw");
        let dir_struct = base.join("structured");
        std::fs::create_dir_all(&dir_raw).unwrap();
        std::fs::create_dir_all(&dir_struct).unwrap();

        // ① 确定性指标：同一份真实 stderr，两种回灌形态的载荷大小
        measure_payload("单错误（少分号）", &dir_raw, &strip_fence(BUGGY));
        measure_payload("级联噪声（漏 include + 括号）", &dir_raw, NOISY);

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .unwrap();

        let (rounds_raw, log_raw) = run_group(&client, port, &dir_raw, false, NOISY).await;
        eprintln!("[AB] raw 组轮次={rounds_raw}：{log_raw:#?}");
        let (rounds_struct, log_struct) = run_group(&client, port, &dir_struct, true, NOISY).await;
        eprintln!("[AB] structured 组轮次={rounds_struct}：{log_struct:#?}");

        assert!(
            rounds_struct <= rounds_raw,
            "结构化错误不应比原始 stderr 需要更多轮次：structured={rounds_struct} raw={rounds_raw}"
        );
    }
}
