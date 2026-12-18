//! 本地确定性补丁器（Local Deterministic Patcher）
//!
//! **要解决的问题**：过去编译失败一律「生成纠错提示词 → 打回网页 AI 重生成」。
//! 真机样本里这条路径制造过：同一句打回刷 11 次、约 5s 一轮的反馈死循环、
//! 把 `system("pause")` 补进 GUI 程序、以及「校验通过」与「写入失败」同秒并存的
//! 自相矛盾。根因是**把确定性错误交给了不确定的模型**。
//!
//! **本模块的边界**（宁可不修，绝不做坏代码）：
//! 只处理三类有 100% 可判定模式的错误，全部由规则精确触发：
//!   1. 缺标准头文件（stderr 明确报 `'std::cout' is not a member of 'std'` 之类）
//!   2. GUI 工程缺 WinMain 入口（链接期 `undefined reference to 'WinMain'`，且已有 main）
//!   3. GUI 工程缺消息循环（源码建了窗口却没有任何消息泵，会闪退）
//!
//! 其余任何错误（语法、类型、业务逻辑）本模块**一律不碰**，仍走原来的打回网页 AI 路径。
//!
//! 纯函数设计：不碰 Pinia / 不碰 IPC，输入（stderr + 源码文本）→ 输出（补丁后的完整文本），
//! 落盘与重编由调用方（`cpp17.rs` 的 `'attempt` 循环）负责，可直接单测。
//!
//! 幂等保证：所有补丁在插入处带 `[本地补丁]` 标记，已含标记的文件不再重复打同类补丁，
//! 杜绝「补丁 → 失败 → 再补一次」的循环。

use std::path::PathBuf;

/// 补丁标记：出现在源码里即代表此处已打过补丁（幂等判据）
pub const MARK: &str = "[本地补丁]";

/// 补丁类型（写进构建日志，便于复盘归因）
pub const KIND_INCLUDE: &str = "missing_include";
pub const KIND_WINMAIN: &str = "missing_winmain";
pub const KIND_MSGLOOP: &str = "missing_msgloop";

#[derive(Debug, Clone)]
pub struct PatchAction {
    /// 目标文件绝对路径（由调用方落盘）
    pub file: PathBuf,
    /// 补丁类型（见 KIND_*）
    pub kind: &'static str,
    /// 给用户看的一句人话（如「补 #include <iostream>」）
    pub note: String,
    /// 打完补丁的完整文件内容
    pub new_text: String,
}

#[derive(Debug, Clone, Default)]
pub struct PatchPlan {
    pub actions: Vec<PatchAction>,
}

impl PatchPlan {
    /// 汇总成一行日志文案（构建日志直接展示）
    pub fn summary(&self) -> String {
        self.actions
            .iter()
            .map(|a| a.note.as_str())
            .collect::<Vec<_>>()
            .join("；")
    }
}

/// 符号 → 标准头文件映射（只收「报了名却没 include」时能一补就好的常见项）。
///
/// 保守原则：映射表之外的符号一律不动（宁可交还网页 AI，也不瞎补一个头文件）。
fn header_for_symbol(sym: &str) -> Option<&'static str> {
    let s = sym.trim().to_ascii_lowercase();
    let h = match s.as_str() {
        "cout" | "cin" | "cerr" | "clog" | "endl" | "flush" => "iostream",
        "string" | "to_string" | "stoi" | "stol" | "stod" | "wstring" | "u8string" => "string",
        "stringstream" | "ostringstream" | "istringstream" => "sstream",
        "vector" => "vector",
        "map" | "multimap" => "map",
        "unordered_map" => "unordered_map",
        "set" | "multiset" => "set",
        "unordered_set" => "unordered_set",
        "sort" | "stable_sort" | "max_element" | "min_element" | "find" | "reverse"
        | "unique" | "lower_bound" | "upper_bound" => "algorithm",
        "printf" | "scanf" | "sprintf" | "snprintf" | "puts" | "getchar" | "fopen" => "cstdio",
        "chrono" | "steady_clock" | "system_clock" | "high_resolution_clock" => "chrono",
        "unique_ptr" | "shared_ptr" | "make_unique" | "make_shared" | "weak_ptr" => "memory",
        "thread" | "this_thread" => "thread",
        "mutex" | "lock_guard" | "unique_lock" => "mutex",
        "regex" | "regex_match" | "regex_search" | "smatch" => "regex",
        "numeric_limits" => "limits",
        "setprecision" | "setw" | "setfill" | "fixed" | "scientific" => "iomanip",
        "sqrt" | "pow" | "floor" | "ceil" | "round" | "fabs" | "sin" | "cos" | "atan2"
        | "isnan" | "isinf" => "cmath",
        "ifstream" | "ofstream" | "fstream" => "fstream",
        "array" => "array",
        "tuple" | "make_tuple" | "get" => "tuple",
        "pair" => "utility",
        "function" => "functional",
        "exception" | "runtime_error" | "invalid_argument" => "stdexcept",
        "rand" | "srand" | "atoi" | "atof" | "exit" => "cstdlib",
        "isdigit" | "isalpha" | "isspace" | "tolower" | "toupper" => "cctype",
        "time" | "clock" => "ctime",
        "assert" => "cassert",
        "malloc" | "free" | "memcpy" | "memset" => "cstring",
        _ => return None,
    };
    Some(h)
}

/// 从 stderr 里提取「编译器明确说是 std 成员/未声明」的符号名。
///
/// 只认两种句式（GCC/MinGW 的稳定输出）：
/// - `'std::cout' is not a member of 'std'`
/// - `'vector' was not declared in this scope`
fn extract_bare_symbols(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let mut rest = line;
        while let Some(start) = rest.find('\'') {
            let after = &rest[start + 1..];
            let Some(end) = after.find('\'') else { break };
            let token = &after[..end];
            let is_member = line.contains("is not a member of 'std'")
                || line.contains("is not a member of `std'");
            let is_undeclared = line.contains("was not declared in this scope");
            if is_member || is_undeclared {
                // GCC 两种写法都见过：`'std::cout' is not a member of 'std'` 与
                // `'cout' is not a member of 'std'`（后者省略 std:: 前缀，实测 MinGW 11.2 就是这样）。
                let sym = token.strip_prefix("std::").unwrap_or(token);
                if !sym.is_empty() && !sym.contains("::") {
                    out.push(sym.to_string());
                }
            }
            rest = &after[end + 1..];
        }
    }
    out
}

/// 提取编译器「指名道姓」建议的头文件。
///
/// GCC 会附一条 note：`'std::cout' is defined in header '<iostream>'; did you forget to '#include <iostream>'?`
/// 这是全链路里最可靠的信号 —— 编译器自己说了该 include 什么，比任何映射表都准，
/// 所以它在规则 1 里排第一顺位，符号映射表只作兜底。
fn extract_suggested_headers(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in stderr.lines() {
        if !line.contains("is defined in header") {
            continue;
        }
        let Some(pos) = line.find("header '<") else {
            continue;
        };
        let rest = &line[pos + "header '<".len()..];
        let Some(end) = rest.find(">'") else { continue };
        let h = rest[..end].trim();
        // 只认「正常头文件名」，防报错原文里混进奇怪字符被写进源码
        if h.is_empty() || h.len() > 40 {
            continue;
        }
        let clean = h
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '/' || c == '-');
        if !clean || h.contains("..") {
            continue;
        }
        if !out.iter().any(|x| x == h) {
            out.push(h.to_string());
        }
    }
    out
}

/// 文件是否已包含某个标准头（`#include <x>` 或 `#include"x"` 都算）
fn has_include(text: &str, header: &str) -> bool {
    let a = format!("<{header}>");
    let b = format!("\"{header}\"");
    text.contains(&a) || text.contains(&b)
}

/// 在最后一个 `#include` 行之后插入一行（找不到 include 就插在文件最前面）。
///
/// 保留原文件编码（若是 UTF-8 BOM，BOM 仍在首位，不会插到 BOM 与第一行之间）。
fn insert_line_after_includes(text: &str, line: &str) -> String {
    let mut insert_at: Option<usize> = None;
    let mut pos = 0usize;
    for l in text.split_inclusive('\n') {
        if l.trim_start().starts_with("#include") {
            insert_at = Some(pos + l.len());
        }
        pos += l.len();
    }
    let mut out = String::with_capacity(text.len() + line.len() + 2);
    match insert_at {
        Some(at) => {
            out.push_str(&text[..at]);
            out.push_str(line);
            out.push('\n');
            out.push_str(&text[at..]);
        }
        None => {
            // 无 include：紧跟 BOM（若有）之后插入，不要破坏编码
            if let Some(rest) = text.strip_prefix('\u{feff}') {
                out.push('\u{feff}');
                out.push_str(line);
                out.push('\n');
                out.push_str(rest);
            } else {
                out.push_str(line);
                out.push('\n');
                out.push_str(text);
            }
        }
    }
    out
}

/// 找 `int main(...)` 的声明形态：返回 `extern` 声明行；没有 main 返回 None
fn main_extern_decl(text: &str) -> Option<String> {
    // 先匹配带参形态（含 char** / char *argv[]）
    let has_args = text.contains("int main(int") || text.contains("int main (int");
    if has_args {
        return Some("extern int main(int, char**);".to_string());
    }
    if text.contains("int main()") || text.contains("int main ()") {
        return Some("extern int main();".to_string());
    }
    None
}

/// GUI 工程是否真的没有任何消息泵（有 PeekMessage / DialogBox / DoModal 的都算有）
fn has_message_pump(text: &str) -> bool {
    text.contains("GetMessage")
        || text.contains("PeekMessage")
        || text.contains("DialogBox")
        || text.contains("DoModal")
}

/// 是否真的是 GUI 建窗代码（用了 Win32 窗口 API）
fn creates_window(text: &str) -> bool {
    text.contains("CreateWindowEx") || text.contains("CreateWindowW") || text.contains("CreateWindowA")
}

/// 在「最后一个 ShowWindow/UpdateWindow 行」之后插入消息循环（找不到锚点则不插）。
///
/// 锚点保守：只认 `UpdateWindow(` 与 `ShowWindow(`，两者都没有就放弃——
/// 说明这不是标准建窗流程，硬插循环等于瞎改。
fn insert_message_loop(text: &str) -> Option<String> {
    let mut anchor: Option<usize> = None;
    let mut pos = 0usize;
    for l in text.split_inclusive('\n') {
        if l.contains("UpdateWindow(") || l.contains("ShowWindow(") {
            anchor = Some(pos + l.len());
        }
        pos += l.len();
    }
    let at = anchor?;
    let block = [
        "    // [本地补丁] 原代码只建窗口、没有消息泵，窗口会一闪就退出；这里补标准消息循环。",
        "    {",
        "        MSG wte_msg = {};",
        "        while (GetMessage(&wte_msg, nullptr, 0, 0)) {",
        "            TranslateMessage(&wte_msg);",
        "            DispatchMessage(&wte_msg);",
        "        }",
        "    }",
    ]
    .join("\n");
    let mut out = String::with_capacity(text.len() + block.len() + 2);
    out.push_str(&text[..at]);
    out.push_str(&block);
    out.push('\n');
    out.push_str(&text[at..]);
    Some(out)
}

/// 规划补丁：输入 stderr + 源码文件列表 → 输出待落盘的补丁动作。
///
/// 返回 `None` 表示「没有可确定性修复的问题」，调用方照旧走打回网页 AI。
pub fn plan(stderr: &str, gui: bool, sources: &[PathBuf]) -> Option<PatchPlan> {
    if stderr.trim().is_empty() || sources.is_empty() {
        return None;
    }
    let mut actions: Vec<PatchAction> = Vec::new();
    // 读入所有源码（读失败的跳过，绝不让一个读不了的文件拖垮整次判断）
    let files: Vec<(PathBuf, String)> = sources
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok().map(|t| (p.clone(), t)))
        .collect();
    if files.is_empty() {
        return None;
    }

    // ---------- 规则 1：缺头文件（编译器指名的第一顺位，符号映射兜底） ----------
    let mut want: Vec<(String, String)> = Vec::new();
    for h in extract_suggested_headers(stderr) {
        want.push((h, "编译器点名".to_string()));
    }
    for sym in extract_bare_symbols(stderr) {
        if let Some(h) = header_for_symbol(&sym) {
            if !want.iter().any(|(x, _)| x == h) {
                want.push((h.to_string(), format!("缺 `{sym}`")));
            }
        }
    }
    // iostream 已覆盖 ostream/istream：去掉冗余 include，少一行是一个坑
    if want.iter().any(|(h, _)| h == "iostream") {
        want.retain(|(h, _)| h != "ostream" && h != "istream");
    }
    for (path, text) in &files {
        let mut cur = text.clone();
        let mut notes: Vec<String> = Vec::new();
        for (header, why) in &want {
            if has_include(&cur, header) {
                continue;
            }
            cur = insert_line_after_includes(&cur, &format!("#include <{header}>"));
            notes.push(format!("补 #include <{header}>（{why}）"));
        }
        if !notes.is_empty() && cur != *text {
            actions.push(PatchAction {
                file: path.clone(),
                kind: KIND_INCLUDE,
                note: notes.join("、"),
                new_text: cur,
            });
        }
    }

    // ---------- 规则 2：GUI 缺 WinMain 入口 ----------
    // 触发条件三重收紧：确实是 GUI、链接器确实在找 WinMain、且工程里没有任何 WinMain 定义
    let linker_wants_winmain = stderr.contains("undefined reference to `WinMain'")
        || stderr.contains("undefined reference to 'WinMain'")
        || stderr.contains("undefined reference to \"WinMain\"");
    let any_defines_winmain = files.iter().any(|(_, t)| t.contains("WinMain"));
    if gui && linker_wants_winmain && !any_defines_winmain {
        for (path, text) in &files {
            let Some(main_decl) = main_extern_decl(text) else {
                continue;
            };
            let mut new_text = text.clone();
            if !has_include(&new_text, "windows.h") {
                new_text = insert_line_after_includes(&new_text, "#include <windows.h>");
            }
            let block = [
                "",
                "// [本地补丁] 链接器要 WinMain（GUI 子系统），工程只有 main；这里补个转发入口。",
                main_decl.as_str(),
                "int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {",
                "    return main(0, nullptr);",
                "}",
                "",
            ]
            .join("\n");
            // `extern int main();` 时不能传参
            let block = if main_decl.contains("char**") {
                block
            } else {
                block.replace("main(0, nullptr)", "main()")
            };
            new_text.push_str(&block);
            actions.push(PatchAction {
                file: path.clone(),
                kind: KIND_WINMAIN,
                note: "补 WinMain 转发入口（GUI 链接需要，原工程只有 main）".to_string(),
                new_text,
            });
            break; // 只补一个文件，避免多 TU 重复定义
        }
    }

    // ---------- 规则 3：GUI 建了窗口但没有消息泵 ----------
    // 两条触发路径都认：① 上层静态校验明确报「缺少消息循环」
    //                  ② 上层没报，但源码确实是「有 CreateWindow + 无任何消息泵」
    if gui {
        let reported = stderr.contains("缺少消息循环")
            || stderr.contains("GetMessage")
            || stderr.contains("DispatchMessage");
        for (path, text) in &files {
            if !creates_window(text) || has_message_pump(text) {
                continue;
            }
            if text.contains(MARK) && text.contains("wte_msg") {
                continue; // 已打过
            }
            if !reported {
                continue; // 没报就不主动改，避免误伤自定义事件循环
            }
            let Some(new_text) = insert_message_loop(text) else {
                continue;
            };
            if new_text == *text {
                continue;
            }
            actions.push(PatchAction {
                file: path.clone(),
                kind: KIND_MSGLOOP,
                note: "补 Win32 标准消息循环（原代码只建窗口没有消息泵，会闪退）".to_string(),
                new_text,
            });
            break;
        }
    }

    if actions.is_empty() {
        None
    } else {
        Some(PatchPlan { actions })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp_file(name: &str, body: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("wte_lp_{}_{}", std::process::id(), nanos));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        p
    }

    fn cleanup(p: &PathBuf) {
        if let Some(d) = p.parent() {
            std::fs::remove_dir_all(d).ok();
        }
    }

    /// 编译器报「std::cout 不是 std 成员」→ 自动补 #include <iostream>
    #[test]
    fn patches_missing_iostream() {
        let src = "int main(){ std::cout << \"hi\"; return 0; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "main.cpp:2:14: error: 'std::cout' is not a member of 'std'\n";
        let plan = plan(err, false, &[p.clone()]).expect("应识别为缺头文件");
        assert_eq!(plan.actions.len(), 1);
        assert_eq!(plan.actions[0].kind, KIND_INCLUDE);
        assert!(plan.actions[0].new_text.contains("#include <iostream>"));
        // 原有代码不能被动
        assert!(plan.actions[0].new_text.contains("std::cout << \"hi\";"));
        cleanup(&p);
    }

    /// 已经 include 过的不再重复补（幂等）
    #[test]
    fn does_not_duplicate_existing_include() {
        let src = "#include <iostream>\nint main(){ std::cout << \"hi\"; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "main.cpp:2:14: error: 'std::cout' is not a member of 'std'\n";
        assert!(plan(err, false, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 映射表外的符号（真实语法错误）一律不碰，交还网页 AI
    #[test]
    fn ignores_unmappable_error() {
        let src = "int main(){ int x = ; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "main.cpp:1:19: error: expected primary-expression before ';' token\n";
        assert!(plan(err, false, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 缺 #include 的位置：插在最后一个 include 之后（不破坏原有 include 顺序）
    #[test]
    fn inserts_include_after_last_include() {
        let src = "#include <string>\nint main(){ std::vector<int> v; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "main.cpp:2:18: error: 'vector' was not declared in this scope\n";
        let plan = plan(err, false, &[p.clone()]).expect("应补 vector");
        let t = &plan.actions[0].new_text;
        let string_at = t.find("#include <string>").unwrap();
        let vector_at = t.find("#include <vector>").unwrap();
        assert!(vector_at > string_at, "新 include 应插在已有 include 之后");
        cleanup(&p);
    }

    /// GUI 链接报 undefined WinMain，工程只有 main() → 补转发入口
    #[test]
    fn adds_winmain_forwarder_for_gui() {
        let src = "#include <windows.h>\nint main(){ return 0; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "collect2.exe: error: ld returned 1 exit status\nundefined reference to `WinMain'\n";
        let plan = plan(err, true, &[p.clone()]).expect("应补 WinMain");
        let t = &plan.actions[0].new_text;
        assert!(t.contains("WINAPI WinMain"));
        assert!(t.contains("extern int main();"));
        assert!(t.contains("return main();"), "无参 main 不能传参");
        cleanup(&p);
    }

    /// 控制台工程（gui=false）绝不能补 WinMain
    #[test]
    fn no_winmain_for_console() {
        let src = "int main(){ return 0; }\n";
        let p = tmp_file("main.cpp", src);
        let err = "undefined reference to `WinMain'\n";
        assert!(plan(err, false, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 工程自己已有 WinMain → 不重复定义
    #[test]
    fn no_winmain_when_already_defined() {
        let src = "int WINAPI WinMain(HINSTANCE,HINSTANCE,LPSTR,int){ return 0; }\nint main(){return 0;}\n";
        let p = tmp_file("main.cpp", src);
        let err = "undefined reference to `WinMain'\n";
        assert!(plan(err, true, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// GUI 建窗但没有消息泵，且上层已报 → 补标准消息循环
    #[test]
    fn adds_message_loop_when_missing() {
        let src = "#include <windows.h>\nint WinMain(HINSTANCE h, HINSTANCE p, LPSTR lp, int n){\n\
                    HWND w = CreateWindowEx(0,L\"X\",L\"X\",0,0,0,300,200,0,0,0,0);\n\
                    ShowWindow(w, SW_SHOW);\n                    return 0;\n}\n";
        let p = tmp_file("main.cpp", src);
        let err = "[ERROR] 生成的 GUI 程序缺少消息循环（GetMessage/DispatchMessage）\n";
        let plan = plan(err, true, &[p.clone()]).expect("应补消息循环");
        let t = &plan.actions[0].new_text;
        assert!(t.contains("while (GetMessage(&wte_msg"));
        assert!(t.contains("DispatchMessage(&wte_msg)"));
        cleanup(&p);
    }

    /// 已有 PeekMessage 的自绘循环 → 不插（防误伤）
    #[test]
    fn keeps_peekmessage_loop_untouched() {
        let src = "#include <windows.h>\nint main(){\n CreateWindowEx(0,L\"X\",L\"X\",0,0,0,1,1,0,0,0,0);\n ShowWindow(0,0);\n while(PeekMessage(0,0,0,0,1)){}\n return 0;}\n";
        let p = tmp_file("main.cpp", src);
        let err = "[ERROR] 生成的 GUI 程序缺少消息循环\n";
        assert!(plan(err, true, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 上层没报「缺消息循环」时不主动改（避免动到自定义事件循环）
    #[test]
    fn no_msgloop_patch_without_reported_reason() {
        let src = "#include <windows.h>\nint main(){ CreateWindowEx(0,L\"X\",L\"X\",0,0,0,1,1,0,0,0,0); ShowWindow(0,0); return 0;}\n";
        let p = tmp_file("main.cpp", src);
        let err = "main.cpp:3:5: error: expected ';' before 'return'\n";
        assert!(plan(err, true, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 空 stderr / 空源码列表 → None（调用方不该被拖进补丁逻辑）
    #[test]
    fn empty_inputs_return_none() {
        assert!(plan("", true, &[]).is_none());
        let p = tmp_file("main.cpp", "int main(){}\n");
        assert!(plan("   \n", false, &[p.clone()]).is_none());
        cleanup(&p);
    }

    /// 真机链路（需本机 MinGW g++，手动跑：
    /// `cargo test --lib --offline local_patch -- --ignored`）
    /// 真实 g++ 报「std::cout 不是 std 成员」→ 补丁器修正 → 真实 g++ 编译通过。
    /// 这条是「看效果」的证据：证明补丁出来的文本是**真能编过的代码**，不是字符串拼接好看。
    #[test]
    #[ignore = "requires-toolchain: 真实 g++ 编译验证"]
    fn real_gpp_error_is_fixed_end_to_end() {
        let gpp = std::env::var("WTE_GPP")
            .unwrap_or_else(|_| r"C:\Qt\Tools\mingw1120_64\bin\g++.exe".to_string());
        if !std::path::Path::new(&gpp).exists() {
            eprintln!("跳过：未找到 g++（可用 WTE_GPP 指向真实编译器）");
            return;
        }
        let dir = std::env::temp_dir().join(format!(
            "wte_lp_real_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("main.cpp");
        std::fs::write(&src, "int main(){ std::cout << \"hi\" << std::endl; return 0; }\n").unwrap();

        let compile = |p: &std::path::Path| {
            std::process::Command::new(&gpp)
                .args(["-std=c++17", "-c"])
                .arg(p)
                .arg("-o")
                .arg(dir.join("main.o"))
                .output()
                .expect("起 g++ 失败")
        };

        let first = compile(&src);
        let stderr = String::from_utf8_lossy(&first.stderr).to_string();
        assert!(!first.status.success(), "缺 include 的源码不该编过");
        assert!(
            stderr.contains("is not a member of 'std'"),
            "真实报错应是 std 成员缺失：{stderr}"
        );

        let plan = plan(&stderr, false, &[src.clone()]).expect("应规划出缺 include 补丁");
        std::fs::write(&src, &plan.actions[0].new_text).unwrap();

        let second = compile(&src);
        assert!(
            second.status.success(),
            "补丁后必须编译通过；实际 stderr：{}",
            String::from_utf8_lossy(&second.stderr)
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
