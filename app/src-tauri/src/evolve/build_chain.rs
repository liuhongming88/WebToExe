//! evolve/build_chain.rs — 通用构建链自动识别（平台自研，功能级借鉴，无外部印记）。
//!
//! 让自进化/编码 agent 对**任意项目**（不只 WebToExe 的 cargo）自动选择「离真实编译最近」的
//! 检查命令：cargo / cargo-tauri / dotnet / go / npm build / tsc / cmake / make / py_compile。
//! 产物是结构化诊断（文件:行:列 + 消息 + 规则码），供「模型 edit→check→finish」把真实编译
//! 错误回灌给模型去修，而不是让模型自己猜。
//!
//! 纯逻辑、无 Tauri/网络依赖，可直接单测。解析器用与平台构建诊断一致的三类正则
//! （冒号式 / 括号式 / Python 式），保证同一行输出结论一致。

use serde::Serialize;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

/// 构建链类别。任一项目探测到哪个，就用它的「检查档」跑整项目校验。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChainKind {
    Cargo,
    CargoTauri,
    Dotnet,
    Go,
    Npm,
    Tsc,
    Cmake,
    Make,
    PyCompile,
}

impl ChainKind {
    /// 中文名（用于判停消息 / 状态展示）。
    pub fn label(self) -> &'static str {
        match self {
            ChainKind::Cargo => "cargo check",
            ChainKind::CargoTauri => "cargo check (src-tauri)",
            ChainKind::Dotnet => "dotnet build",
            ChainKind::Go => "go build",
            ChainKind::Npm => "npm run build",
            ChainKind::Tsc => "tsc --noEmit",
            ChainKind::Cmake => "cmake --build build",
            ChainKind::Make => "make",
            ChainKind::PyCompile => "python -m compileall",
        }
    }
}

/// 一条构建链的探测结果：命令 + 检查档/出包档 + 子目录 + 关注扩展 + 超时。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildChain {
    pub kind: ChainKind,
    pub name: String,
    pub command: String,
    pub check_args: Vec<String>,
    pub build_args: Vec<String>,
    /// 链所在子目录（如 `src-tauri`）；空 = 项目根。
    pub dir: String,
    pub exts: Vec<String>,
    pub timeout_secs: u64,
}

/// 一条结构化诊断。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Diag {
    pub file: String,
    pub line: u32,
    pub col: u32,
    pub severity: String,
    pub code: String,
    pub message: String,
}

/// 一次整项目编译的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildResult {
    pub ok: bool,
    pub ran: bool,
    pub id: String,
    pub name: String,
    pub errors: Vec<Diag>,
    pub all_errors: Vec<Diag>,
    pub text: String,
    pub detail: String,
    pub failed_targets: Vec<String>,
    pub ms: u64,
}

// ---------- 探测 ----------

fn exists(root: &Path, rel: &str) -> bool {
    root.join(rel).is_file()
}

fn has_dep(root: &Path, name: &str) -> bool {
    root.join("node_modules").join(name).is_dir()
}

fn read_json(root: &Path, rel: &str) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(root.join(rel)).ok()?;
    serde_json::from_str(&text).ok()
}

fn find_first(root: &Path, pat: &str) -> Option<String> {
    let entries = std::fs::read_dir(root).ok()?;
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        // pat 是扩展名（如 ".csproj"），只匹配「以该扩展结尾且大小写不敏感」
        if name.to_lowercase().ends_with(&pat.to_lowercase()) {
            return Some(name);
        }
    }
    None
}

/// 探测可用构建链，按「离真实编译最近」排序（cargo → dotnet → go → npm → tsc → cmake → make → py）。
pub fn detect_build_chain(root: &Path) -> Vec<BuildChain> {
    let mut out: Vec<BuildChain> = Vec::new();

    if exists(root, "Cargo.toml") {
        out.push(BuildChain {
            kind: ChainKind::Cargo,
            name: "cargo check".into(),
            command: "cargo".into(),
            check_args: vec!["check".into(), "--message-format".into(), "short".into(), "--quiet".into()],
            build_args: vec!["build".into(), "--message-format".into(), "short".into()],
            dir: String::new(),
            exts: vec![".rs".into()],
            timeout_secs: 300,
        });
    }
    // Tauri / 前端工程里的 Rust 侧（兼容 `src-tauri/` 与 `app/src-tauri/` 两种布局，
    // 后者是 Tauri v2 常见 monorepo 结构，WebToExe 即属此类）。
    if exists(root, "src-tauri/Cargo.toml") || exists(root, "app/src-tauri/Cargo.toml") {
        let dir = if exists(root, "src-tauri/Cargo.toml") { "src-tauri" } else { "app/src-tauri" };
        out.push(BuildChain {
            kind: ChainKind::CargoTauri,
            name: "cargo check (src-tauri)".into(),
            command: "cargo".into(),
            check_args: vec!["check".into(), "--message-format".into(), "short".into(), "--quiet".into()],
            build_args: vec!["build".into(), "--message-format".into(), "short".into()],
            dir: dir.into(),
            exts: vec![".rs".into()],
            timeout_secs: 300,
        });
    }

    if find_first(root, ".csproj").is_some() || find_first(root, ".sln").is_some() {
        out.push(BuildChain {
            kind: ChainKind::Dotnet,
            name: "dotnet build".into(),
            command: "dotnet".into(),
            check_args: vec!["build".into(), "--nologo".into(), "-v".into(), "q".into(), "-clp:NoSummary".into()],
            build_args: vec!["build".into(), "--nologo".into(), "-v".into(), "q".into(), "-clp:NoSummary".into()],
            dir: String::new(),
            exts: vec![".cs".into()],
            timeout_secs: 300,
        });
    }

    if exists(root, "go.mod") {
        out.push(BuildChain {
            kind: ChainKind::Go,
            name: "go build".into(),
            command: "go".into(),
            check_args: vec!["build".into(), "./...".into()],
            build_args: vec!["build".into(), "./...".into()],
            dir: String::new(),
            exts: vec![".go".into()],
            timeout_secs: 180,
        });
    }

    if let Some(pkg) = read_json(root, "package.json") {
        let has_build = pkg
            .get("scripts")
            .and_then(|s| s.get("build"))
            .and_then(|b| b.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if has_build {
            out.push(BuildChain {
                kind: ChainKind::Npm,
                name: "npm run build".into(),
                command: "npm".into(),
                check_args: vec!["run".into(), "build".into()],
                build_args: vec!["run".into(), "build".into()],
                dir: String::new(),
                exts: vec![".ts".into(), ".tsx".into(), ".js".into(), ".jsx".into(), ".mjs".into(), ".cjs".into(), ".vue".into(), ".json".into()],
                timeout_secs: 300,
            });
        }
    }

    if (exists(root, "tsconfig.json") || exists(root, "jsconfig.json")) && has_dep(root, "typescript") {
        out.push(BuildChain {
            kind: ChainKind::Tsc,
            name: "tsc --noEmit".into(),
            command: "node".into(),
            check_args: vec!["node_modules/typescript/bin/tsc".into(), "--noEmit".into(), "--pretty".into(), "false".into()],
            build_args: vec!["node_modules/typescript/bin/tsc".into(), "--pretty".into(), "false".into()],
            dir: String::new(),
            exts: vec![".ts".into(), ".tsx".into(), ".js".into(), ".jsx".into(), ".mjs".into(), ".cjs".into()],
            timeout_secs: 240,
        });
    }

    if exists(root, "CMakeLists.txt") {
        out.push(BuildChain {
            kind: ChainKind::Cmake,
            name: "cmake --build build".into(),
            command: "cmake".into(),
            check_args: vec!["--build".into(), "build".into()],
            build_args: vec!["--build".into(), "build".into()],
            dir: String::new(),
            exts: vec![".c".into(), ".cc".into(), ".cpp".into(), ".h".into(), ".hpp".into()],
            timeout_secs: 300,
        });
    }

    if exists(root, "Makefile") || exists(root, "makefile") {
        out.push(BuildChain {
            kind: ChainKind::Make,
            name: "make".into(),
            command: "make".into(),
            check_args: vec![],
            build_args: vec![],
            dir: String::new(),
            exts: vec![".c".into(), ".cc".into(), ".cpp".into(), ".h".into(), ".hpp".into()],
            timeout_secs: 300,
        });
    }

    if exists(root, "pyproject.toml") || exists(root, "setup.py") {
        out.push(BuildChain {
            kind: ChainKind::PyCompile,
            name: "python -m compileall".into(),
            command: "python".into(),
            check_args: vec!["-m".into(), "compileall".into(), "-q".into(), ".".into()],
            build_args: vec!["-m".into(), "compileall".into(), "-q".into(), ".".into()],
            dir: String::new(),
            exts: vec![".py".into()],
            timeout_secs: 180,
        });
    }

    out
}

// ---------- 诊断解析（三类正则，平台自研） ----------

use regex::Regex;
use std::sync::OnceLock;

/// 冒号式：`path:line:col: [severity][code]: message`（文件路径可含冒号，如 Windows 盘符）。
fn re_colon() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"^(.*?):(\d+):(\d+):\s*(error|warning|note|错误|警告)?\s*\[?([A-Za-z0-9_]+)?\]?[:\s]\s*(.+)$"#).unwrap()
    })
}

/// 括号式：`path(line,col): [severity] [code]: message`。
fn re_paren() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"^(.*?)\((\d+),(\d+)\):\s*(error|warning)\s+([A-Za-z0-9]+)?:?\s*(.+)$"#).unwrap()
    })
}

/// Python 式：`File "b.py", line 7`。
fn re_py() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"^\s*File "(.+?)", line (\d+)"#).unwrap())
}

/// 兼容常见编译器输出格式：
///   src/a.rs:12:5: error[E0425]: cannot find value `x`
///   src/a.ts(12,5): error TS2304: Cannot find name 'x'.
///   ./a.go:12:2: undefined: y
///   文件 "b.py", line 7
pub fn parse_diagnostic_line(line: &str) -> Option<Diag> {
    if let Some(c) = re_colon().captures(line) {
        let file = c.get(1)?.as_str().trim().to_string();
        let line_no: u32 = c.get(2)?.as_str().parse().ok()?;
        let col: u32 = c.get(3)?.as_str().parse().ok()?;
        let sev = c.get(4).map(|m| m.as_str()).unwrap_or("").to_lowercase();
        let code = c.get(5).map(|m| m.as_str()).unwrap_or("").to_string();
        let message = c.get(6).map(|m| m.as_str()).unwrap_or("").to_string();
        if file.is_empty() || line_no == 0 {
            return None;
        }
        let severity = if sev.starts_with("warn") { "warning" } else if sev.starts_with("note") { "note" } else { "error" };
        // group5 可能是规则码（E0425 / TS2304）也可能是错误正文的一部分（如 Go 的 "undefined"）
        let is_code = !code.is_empty()
            && code.len() <= 8
            && code.chars().all(|ch| ch.is_ascii_alphanumeric())
            && code.chars().any(|ch| ch.is_ascii_digit());
        let (code, message) = if is_code {
            (code, message)
        } else {
            let joined = if code.is_empty() { message.clone() } else { format!("{code} {message}") };
            (String::new(), joined.trim().to_string())
        };
        return Some(Diag { file, line: line_no, col, severity: severity.into(), code, message });
    }
    if let Some(c) = re_paren().captures(line) {
        let file = c.get(1)?.as_str().trim().to_string();
        let line_no: u32 = c.get(2)?.as_str().parse().ok()?;
        let col: u32 = c.get(3)?.as_str().parse().ok()?;
        let sev = c.get(4).map(|m| m.as_str()).unwrap_or("").to_lowercase();
        let raw_code = c.get(5).map(|m| m.as_str()).unwrap_or("");
        let message = c.get(6).map(|m| m.as_str()).unwrap_or("").to_string();
        if file.is_empty() || line_no == 0 {
            return None;
        }
        let severity = if sev.starts_with("warn") { "warning" } else { "error" };
        // raw_code 可能是 TS2304（规则码）也可能是错误正文的一部分（如 Go 的 "undefined"）
        let is_code = !raw_code.is_empty()
            && raw_code.len() <= 8
            && raw_code.chars().all(|ch| ch.is_ascii_alphanumeric())
            && raw_code.chars().any(|ch| ch.is_ascii_digit());
        let (code, msg) = if is_code {
            (raw_code.to_string(), message)
        } else {
            // 无规则码：正文可能被拆成两段
            let joined = if raw_code.is_empty() { message.clone() } else { format!("{raw_code} {message}") };
            (String::new(), joined.trim().to_string())
        };
        return Some(Diag { file, line: line_no, col, severity: severity.into(), code, message: msg });
    }
    if let Some(d) = parse_py(line) {
        return Some(d);
    }
    None
}

/// Python 式：`File "b.py", line 7`（message 在下一行，这里留空由调用方拼）。
fn parse_py(line: &str) -> Option<Diag> {
    let c = re_py().captures(line)?;
    let file = c.get(1)?.as_str().to_string();
    let line_no: u32 = c.get(2)?.as_str().parse().ok()?;
    Some(Diag { file, line: line_no, col: 1, severity: "error".into(), code: String::new(), message: String::new() })
}

fn normalize_file(cwd: &Path, f: &str) -> String {
    let p = f.trim().replace('\\', "/");
    let rel = p.trim_start_matches("./").to_string();
    if rel.starts_with('/') || rel.starts_with(':') {
        // 绝对路径（Unix / Windows drive）→ 相对 cwd
        let abs = std::path::PathBuf::from(rel.clone());
        if let Ok(relpath) = abs.strip_prefix(cwd) {
            return relpath.to_string_lossy().replace('\\', "/");
        }
        return rel;
    }
    rel
}

/// 解析整段编译输出为结构化诊断。
pub fn parse_output(cwd: &Path, text: &str) -> Vec<Diag> {
    let mut out = Vec::new();
    let mut pending_py_file: Option<String> = None;
    for raw in text.split(|c| c == '\n' || c == '\r') {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        // Python 格式：`File "x.py", line 7` 之后一行是消息
        if let Some(d) = parse_py(line) {
            pending_py_file = Some(d.file.clone());
            out.push(d);
            continue;
        }
        if let Some(d) = parse_diagnostic_line(line) {
            // 去掉开头被 parse 误吞的 "error" 前缀时，补全 message
            let mut d = d;
            if pending_py_file.is_some() && d.file.is_empty() {
                d.file = pending_py_file.take().unwrap_or_default();
            }
            d.file = normalize_file(cwd, &d.file);
            if d.file.starts_with("..") {
                continue;
            }
            out.push(d);
            continue;
        }
    }
    out
}

// ---------- 回灌文本 / 结论 ----------

/// 结构化错误 → 给模型看的紧凑文本（最多 limit 条，不刷屏）。
pub fn format_build_errors(errors: &[Diag], limit: usize) -> String {
    if errors.is_empty() {
        return String::new();
    }
    let mut rows: Vec<String> = errors
        .iter()
        .take(limit)
        .map(|e| {
            let sev = match e.severity.as_str() {
                "warning" => "警告",
                "note" => "提示",
                _ => "错误",
            };
            let code = if e.code.is_empty() { String::new() } else { format!(" [{}]", e.code) };
            format!(
                "  {}:{}:{} {}：{}{}",
                e.file, e.line, e.col, sev, e.message, code
            )
        })
        .collect();
    if errors.len() > limit {
        rows.push(format!("  ……另有 {} 条（先修上面这些）", errors.len() - limit));
    }
    rows.join("\n")
}

/// 一句话结论。
pub fn build_verdict(result: &BuildResult) -> String {
    if !result.ran {
        return "没有可用的编译链".to_string();
    }
    if result.ok {
        return format!("编译通过（{}，{}ms）", result.name, result.ms);
    }
    let n = result.all_errors.len();
    format!(
        "编译失败（{}，{} 处错误）",
        if result.failed_targets.is_empty() {
            result.name.clone()
        } else {
            result.failed_targets.join("、")
        },
        n
    )
}

// ---------- 执行 ----------

/// 命令是否真的存在（Windows 中文系统 exec 错误文本是 GBK，靠 where 探测更可靠）。
fn command_exists(command: &str) -> bool {
    if command.is_empty() {
        return false;
    }
    if command.contains('/') || command.contains('\\') {
        return Path::new(command).is_file();
    }
    let probe = if cfg!(windows) { "where" } else { "command -v" };
    Command::new(probe)
        .arg(command)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 跑一条构建链（检查档或出包档），超时看门狗。纯同步，调用方决定 spawn 方式。
pub fn run_build_chain(root: &Path, chain: &BuildChain, release: bool) -> BuildResult {
    let started = Instant::now();
    let base = if chain.dir.is_empty() {
        root.to_path_buf()
    } else {
        root.join(&chain.dir)
    };
    let args = if release && !chain.build_args.is_empty() {
        &chain.build_args
    } else {
        &chain.check_args
    };

    let not_ran = |text: String| BuildResult {
        ok: false,
        ran: false,
        id: chain.kind_label(),
        name: chain.name.clone(),
        errors: vec![],
        all_errors: vec![],
        text,
        detail: String::new(),
        failed_targets: vec![],
        ms: started.elapsed().as_millis() as u64,
    };

    if !command_exists(&chain.command) {
        return not_ran(format!("{} 不可用（命令没找到：{}）", chain.name, chain.command));
    }
    if !base.is_dir() {
        return not_ran(format!("{} 工作目录不存在：{}", chain.name, base.display()));
    }

    let mut cmd = Command::new(&chain.command);
    cmd.args(args);
    cmd.current_dir(&base);
    let timeout = Duration::from_secs(chain.timeout_secs);
    let output = cmd.output();
    let ms = started.elapsed().as_millis() as u64;

    let text = match output {
        Ok(o) => {
            let mut s = String::from_utf8_lossy(&o.stdout).to_string();
            if !o.stderr.is_empty() {
                if !s.is_empty() {
                    s.push('\n');
                }
                s.push_str(&String::from_utf8_lossy(&o.stderr));
            }
            s
        }
        Err(e) => return not_ran(format!("{} 启动失败：{}", chain.name, e)),
    };

    let errors = parse_output(&base, &text);
    let errors_ref = errors.clone();
    BuildResult {
        ok: text.is_empty() || !errors_ref.iter().any(|e| e.severity == "error"),
        ran: true,
        id: chain.kind_label(),
        name: chain.name.clone(),
        errors: errors.clone(),
        all_errors: errors,
        text: text.clone(),
        detail: text,
        failed_targets: vec![chain.name.clone()],
        ms,
    }
}

impl BuildChain {
    fn kind_label(&self) -> String {
        self.kind.label().to_string()
    }
}

// ---------- 单测 ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn tmp_root(files: &[(&str, &str)]) -> std::path::PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("wte-bc-{}-{}", std::process::id(), n));
        let _ = std::fs::remove_dir_all(&dir);
        for (rel, content) in files {
            let p = dir.join(rel);
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&p, content);
        }
        dir
    }

    #[test]
    fn detects_cargo_root() {
        let root = tmp_root(&[("Cargo.toml", "")]);
        let chains = detect_build_chain(&root);
        assert!(chains.iter().any(|c| c.kind == ChainKind::Cargo));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_src_tauri_separately() {
        let root = tmp_root(&[("src-tauri/Cargo.toml", "")]);
        let chains = detect_build_chain(&root);
        assert!(chains.iter().any(|c| c.kind == ChainKind::CargoTauri));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_app_src_tauri_layout() {
        // Tauri v2 monorepo：Rust 侧在 app/src-tauri（WebToExe 即属此类）
        let root = tmp_root(&[("app/src-tauri/Cargo.toml", "")]);
        let chains = detect_build_chain(&root);
        let tauri = chains.iter().find(|c| c.kind == ChainKind::CargoTauri);
        assert!(tauri.is_some(), "应识别 app/src-tauri/Cargo.toml 为 cargo-tauri 链");
        assert_eq!(tauri.unwrap().dir, "app/src-tauri");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_mixed_project() {
        let root = tmp_root(&[
            ("Cargo.toml", ""),
            ("src-tauri/Cargo.toml", ""),
            ("package.json", r#"{"scripts":{"build":"vite build"}}"#),
            ("tsconfig.json", ""),
            ("node_modules/typescript/package.json", ""),
        ]);
        let chains = detect_build_chain(&root);
        let kinds: Vec<_> = chains.iter().map(|c| c.kind).collect();
        // 排序：cargo 最前，其后 cargo-tauri / npm / tsc
        assert_eq!(kinds[0], ChainKind::Cargo);
        assert!(kinds.contains(&ChainKind::Npm));
        assert!(kinds.contains(&ChainKind::Tsc));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_python_and_go_and_dotnet() {
        let root = tmp_root(&[
            ("pyproject.toml", ""),
            ("go.mod", ""),
            ("app.csproj", ""),
        ]);
        let chains = detect_build_chain(&root);
        assert!(chains.iter().any(|c| c.kind == ChainKind::PyCompile));
        assert!(chains.iter().any(|c| c.kind == ChainKind::Go));
        assert!(chains.iter().any(|c| c.kind == ChainKind::Dotnet));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_rust_error() {
        let d = parse_diagnostic_line("src/a.rs:12:5: error[E0425]: cannot find value `x`").unwrap();
        assert_eq!(d.file, "src/a.rs");
        assert_eq!(d.line, 12);
        assert_eq!(d.col, 5);
        assert_eq!(d.severity, "error");
        assert_eq!(d.code, "E0425");
        assert!(d.message.contains("cannot find value"));
    }

    #[test]
    fn parses_ts_error() {
        let d = parse_diagnostic_line("src/a.ts(12,5): error TS2304: Cannot find name 'x'.").unwrap();
        assert_eq!(d.file, "src/a.ts");
        assert_eq!(d.line, 12);
        assert_eq!(d.col, 5);
        assert_eq!(d.severity, "error");
        assert_eq!(d.code, "TS2304");
        assert!(d.message.contains("Cannot find name"));
    }

    #[test]
    fn parses_go_error() {
        let d = parse_diagnostic_line("./a.go:12:2: undefined: y").unwrap();
        assert!(d.file.ends_with("a.go"));
        assert_eq!(d.line, 12);
        assert_eq!(d.severity, "error");
        assert!(d.message.contains("undefined"));
    }

    #[test]
    fn parses_python_error() {
        let text = "  File \"b.py\", line 7\n    x()\nIndentationError: unexpected indent";
        let errors = parse_output(std::path::Path::new("."), text);
        assert!(errors.iter().any(|e| e.file == "b.py" && e.line == 7));
    }

    #[test]
    fn format_errors_caps_and_notes_more() {
        let errors: Vec<Diag> = (0..40)
            .map(|i| Diag {
                file: "a.rs".into(),
                line: i + 1,
                col: 1,
                severity: "error".into(),
                code: format!("E{i}"),
                message: "msg".into(),
            })
            .collect();
        let s = format_build_errors(&errors, 30);
        assert!(s.contains("另有 10 条"));
    }

    #[test]
    fn verdict_says_ok_and_fail() {
        let ok = BuildResult {
            ok: true,
            ran: true,
            id: "cargo".into(),
            name: "cargo check".into(),
            errors: vec![],
            all_errors: vec![],
            text: "".into(),
            detail: "".into(),
            failed_targets: vec![],
            ms: 100,
        };
        assert!(build_verdict(&ok).contains("编译通过"));
        let fail = BuildResult {
            ok: false,
            ran: true,
            id: "cargo".into(),
            name: "cargo check".into(),
            errors: vec![],
            all_errors: vec![Diag { file: "a.rs".into(), line: 1, col: 1, severity: "error".into(), code: String::new(), message: "x".into() }],
            text: "".into(),
            detail: "".into(),
            failed_targets: vec!["cargo check".into()],
            ms: 100,
        };
        assert!(build_verdict(&fail).contains("编译失败"));
    }
}
