    use super::{
        braces_unbalanced, install_dir_reason, is_probe_source_ext, looks_like_full_project,
        read_project_files, scan_all_source_files, scan_project_file_list, truncate_code,
        MAX_CONTEXT_BYTES,
    };

    #[tokio::test]
    async fn probe_project_root_ignores_backup_and_dependency_dirs() {
        let base = std::env::temp_dir().join(format!("wte_probe_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join(".wte-backup")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/pkg")).unwrap();
        std::fs::write(base.join("src/app.cpp"), "int main(){}").unwrap();
        std::fs::write(base.join("meta.json"), "{}").unwrap();
        // 备份/依赖里的源码不该算「当前项目源码」：否则注入数量与 list_dir 对不上，
        // 模型会反复确认而不写码（真机 12-05 卡在中间）。
        std::fs::write(base.join(".wte-backup/old.cpp"), "int old(){}").unwrap();
        std::fs::write(base.join("node_modules/pkg/lib.js"), "module.exports={}").unwrap();

        let r = super::probe_project_root(base.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(r.source_files, 2, "只算 src/app.cpp 与 meta.json");
        assert_eq!(r.top_entries, 2, "只算 src 与 meta.json 两个顶层条目");
        assert!(!r.preview.iter().any(|x| x.contains("wte-backup")));
        assert!(!r.preview.iter().any(|x| x.contains("node_modules")));
        // 递归源码样本用于判项目主体语言（顶层 preview 里看不到 src/ 下的 html/cpp）
        assert!(
            r.source_sample.iter().any(|x| x == "src/app.cpp"),
            "source_sample 应包含递归源码相对路径，实际 {:?}",
            r.source_sample
        );
        assert!(!r.source_sample.iter().any(|x| x.contains("wte-backup")));
        assert!(!r.source_sample.iter().any(|x| x.contains("node_modules")));
        // 顶层目录聚合：src 与根目录各 1 个源码，备份/依赖不参与
        let src = r.top_dirs.iter().find(|d| d.path == "src").map(|d| d.files);
        assert_eq!(src, Some(1), "top_dirs 应统计 src=1，实际 {:?}", r.top_dirs);
        assert_eq!(
            r.top_dirs.iter().map(|d| d.files).sum::<usize>(),
            2,
            "top_dirs 合计应等于 source_files（2）"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- 全量统计：scan_all_source_files 不得被 32 文件上下文预算截断 ----

    #[test]
    fn scan_all_source_files_ignores_context_budget() {
        let base = std::env::temp_dir().join(format!("wte_stat_{}", std::process::id()));
        let app_src = base.join("app").join("src");
        std::fs::create_dir_all(&app_src).unwrap();
        for i in 0..40 {
            std::fs::write(
                app_src.join(format!("m{i}.ts")),
                format!("export const v{i} = {i};\n"),
            )
            .unwrap();
        }
        std::fs::write(base.join("README.md"), "# r\n").unwrap();
        let scanned = scan_all_source_files(&base);
        assert!(
            scanned.len() > 32,
            "统计不能被 32 预算截断，实际 {}",
            scanned.len()
        );
        assert!(
            scanned.iter().any(|f| f.path.starts_with("app/src/")),
            "必须扫到 app/src 下的 ts"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn scan_project_file_list_covers_app_subtree() {
        let base = std::env::temp_dir().join(format!("wte_list_{}", std::process::id()));
        let app_src = base.join("app").join("src");
        std::fs::create_dir_all(&app_src).unwrap();
        for i in 0..40 {
            std::fs::write(app_src.join(format!("c{i}.ts")), "export {};\n").unwrap();
        }
        std::fs::write(base.join("README.md"), "# r\n").unwrap();
        let list = scan_project_file_list(&base);
        assert!(list.len() > 32, "全量清单应超过 32，实际 {}", list.len());
        assert!(
            list.iter().any(|(p, _)| p == "app/src/c0.ts"),
            "必须包含 app/src 下的文件"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 项目目录体检：is_probe_source_ext / install_dir_reason ----

    #[test]
    fn probe_ext_accepts_all_languages() {
        for c in [
            "a.cpp", "a.cc", "a.h", "a.hpp", "a.py", "a.js", "a.ts", "a.tsx", "a.vue", "a.html",
            "a.css", "a.json", "a.md", "a.rs", "a.go", "a.java", "a.kt", "a.cs", "a.rb", "a.php",
            "a.yml", "a.toml", "a.sh", "a.ps1", "a.svelte", "a.mjs",
        ] {
            assert!(
                is_probe_source_ext(std::path::Path::new(c)),
                "应识别 {c} 为源码"
            );
        }
    }

    #[test]
    fn probe_ext_rejects_binary_and_unknown() {
        for c in [
            "a.exe",
            "a.dll",
            "a.ico",
            "a.png",
            "a.asar",
            "a.zip",
            "a.bin",
            "a.o",
            "a.obj",
            "a.dat",
            "a.woff2",
            "a.log",
            "a.txt",
            "a.gitignore",
        ] {
            assert!(
                !is_probe_source_ext(std::path::Path::new(c)),
                "不应识别 {c} 为源码"
            );
        }
    }

    #[test]
    fn probe_ext_case_insensitive() {
        assert!(is_probe_source_ext(std::path::Path::new("MAIN.CPP")));
        assert!(is_probe_source_ext(std::path::Path::new("App.Vue")));
        assert!(is_probe_source_ext(std::path::Path::new("README.MD")));
    }

    #[test]
    fn install_dir_reason_hits_programs_and_appdata() {
        assert!(install_dir_reason(std::path::Path::new(r"C:\Program Files\Trae CN")).is_some());
        assert!(install_dir_reason(std::path::Path::new(
            r"C:\Users\me\AppData\Local\Programs\Trae CN"
        ))
        .is_some());
        assert!(
            install_dir_reason(std::path::Path::new(r"C:\Users\me\AppData\Roaming\SomeApp"))
                .is_some()
        );
    }

    /// 防误删关键：自定义安装目录（D:\WebToExeLhm）不在 Program Files/AppData 下，
    /// 但目录里有 web-to-exe.exe，必须被识别为安装目录，否则项目根防呆形同虚设。
    #[test]
    fn install_dir_reason_hits_custom_install_with_exe() {
        let base = std::env::temp_dir().join(format!("wte_probe_install_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("web-to-exe.exe"), b"fake").unwrap();
        assert!(
            install_dir_reason(&base).is_some(),
            "含 web-to-exe.exe 的目录必须被识别为安装目录"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 多目录源码工程（app/src + src-tauri）必须被识别为全量工程，否则 analyze 漏扫。
    #[test]
    fn looks_like_full_project_detects_app_src() {
        let base = std::env::temp_dir().join(format!("wte_fullproj_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("app").join("src")).unwrap();
        std::fs::create_dir_all(base.join("app").join("src-tauri").join("src")).unwrap();
        assert!(
            looks_like_full_project(&base),
            "app/src + src-tauri 应判为多目录工程"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn install_dir_reason_none_for_normal_projects() {
        assert!(install_dir_reason(std::path::Path::new(r"D:\projects\my_game")).is_none());
        assert!(install_dir_reason(std::path::Path::new(
            r"C:\Users\me\Documents\WebToExeLhm_Projects\贪吃蛇_20261113"
        ))
        .is_none());
    }

    // ---- 大文件防爆：truncate_code / read_project_files 单文件 2MB 硬上限 ----

    #[test]
    fn truncate_code_keeps_short_untouched() {
        let s = "hello 你好";
        let (out, clipped) = truncate_code(s, 1024);
        assert_eq!(out, s, "未超限应原样返回");
        assert!(!clipped, "未超限不应标记截断");
    }

    #[test]
    fn truncate_code_clips_over_limit() {
        let s = "abcdefghij"; // 10 字节
        let (out, clipped) = truncate_code(s, 5);
        assert!(clipped, "超限应标记截断");
        assert_eq!(out, "abcde", "ASCII 应按字节精确截断");
        assert_eq!(out.len(), 5);
    }

    #[test]
    fn truncate_code_is_utf8_boundary_safe() {
        let s = "你好世界"; // 每字 3 字节
        let (out, clipped) = truncate_code(s, 7);
        assert!(clipped);
        assert!(s.starts_with(&out), "截断结果必须是原串前缀");
        assert!(
            std::str::from_utf8(out.as_bytes()).is_ok(),
            "不得在 UTF-8 多字节字符中间切断"
        );
        assert!(out.len() < s.len(), "确实发生截断");
    }

    #[test]
    fn read_project_files_truncates_oversize_file() {
        let base = std::env::temp_dir().join(format!("wte_bigfile_{}", std::process::id()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        // 构造 >2MB 文件（2MB + 100 字节），验证单文件防爆上限触发
        let big = "A".repeat(2 * 1024 * 1024 + 100);
        std::fs::write(src.join("big.cpp"), &big).unwrap();

        let rt = tokio::runtime::Runtime::new().unwrap();
        let result = rt.block_on(read_project_files(
            base.to_string_lossy().to_string(),
            vec!["src/big.cpp".to_string()],
        ));
        let bundle = result.expect("读取应成功");
        assert!(bundle.truncated, "超 2MB 文件应标记截断");
        assert!(!bundle.files.is_empty(), "应返回文件");
        assert!(
            bundle.files[0].bytes <= MAX_CONTEXT_BYTES,
            "单文件不得超过上下文预算，实际 {}",
            bundle.files[0].bytes
        );
        assert!(
            bundle.warnings.iter().any(|w| w.contains("超过 2MB")),
            "应含 2MB 防爆警告，得到：{:?}",
            bundle.warnings
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 完整代码：字符串/字符/注释里的括号不参与计数，正常配平。
    #[test]
    fn balanced_code_passes() {
        let ok = r#"
#include <iostream>
int main() {
    // 注释里有一个孤括号 {
    std::string s = "字符串里的 } 也忽略";
    char c = '{';
    /* 块注释 { { { */
    std::cout << s << c;
    return 0;
}
"#;
        assert!(!braces_unbalanced(ok));
    }

    /// 流式截断：只抓到函数开头就被切断。
    #[test]
    fn truncated_code_rejected() {
        let cut = "int main() {\n    char board[15][15];\n    for (int i = 0;";
        assert!(braces_unbalanced(cut));
    }

    /// 截断点在字符串或块注释中间时同样判定为不完整。
    #[test]
    fn truncated_inside_string_or_comment_rejected() {
        assert!(braces_unbalanced("int main() { std::string s = \"abc"));
        assert!(braces_unbalanced("int main() { /* 未闭合注释"));
    }

    /// } 多于 { 不算截断方向：交给编译器报语法错，不拦截写入。
    #[test]
    fn extra_closing_brace_not_truncation() {
        assert!(!braces_unbalanced("int main() { } }"));
    }

    /// RAG 签名提取：抓到 class 与函数定义行，跳过控制流与语句。
    #[test]
    fn extract_signatures_finds_classes_and_functions() {
        let code = r#"
#include <iostream>
class SnakeGame {
public:
    void run();
private:
    int score;
};
void drawBoard(int n) {
    std::cout << n;
}
int main() {
    for (int i = 0; i < 3; i++) {
        drawBoard(i);
    }
    return 0;
}
"#;
        let sigs = super::extract_signatures(code);
        assert!(
            sigs.iter().any(|s| s.starts_with("class SnakeGame")),
            "{sigs:?}"
        );
        assert!(sigs.iter().any(|s| s.contains("drawBoard")), "{sigs:?}");
        assert!(sigs.iter().any(|s| s.contains("main")), "{sigs:?}");
        // 控制流行不能被当成函数签名
        assert!(!sigs.iter().any(|s| s.starts_with("for")), "{sigs:?}");
    }

    /// Python 技能：只提取 ```python / ```py 围栏，不会把 ```cpp 混进来。
    #[test]
    fn python_blocks_only_match_python_fences() {
        let text = "这是代码：\n```python\nprint(1)\n```\n附带说明\n";
        let blocks = super::extract_fenced_blocks(text, &["", "python", "python3", "py"]);
        assert_eq!(blocks.len(), 1);
        assert!(blocks[0].contains("print(1)"), "{blocks:?}");
        let cpp = "```cpp\nint main(){}\n```";
        assert!(super::extract_fenced_blocks(cpp, &["", "python", "python3", "py"]).is_empty());
    }

    /// 未显式传 language 时，靠围栏标签兜底识别 Python。
    #[test]
    fn python_fence_detected_without_language() {
        assert!(super::detect_python_fence("```python\nprint(1)\n```"));
        assert!(super::detect_python_fence("```py\nprint(1)\n```"));
        assert!(!super::detect_python_fence("```cpp\nint main(){}\n```"));
    }

    /// Diff：解析 SEARCH/REPLACE 并在原文上精确替换。
    #[test]
    fn diff_parse_and_apply() {
        let original =
            "#include <iostream>\nint main() {\n    std::cout << \"hi\";\n    return 0;\n}\n";
        let diff = "<<<<<<< SEARCH\n    std::cout << \"hi\";\n=======\n    std::cout << \"hello\" << std::endl;\n>>>>>>> REPLACE\n";
        let patches = super::parse_search_replace(diff);
        assert_eq!(patches.len(), 1);
        let (body, added, failed) = super::apply_patches(original, &patches);
        assert!(failed.is_empty(), "{failed:?}");
        assert!(body.contains("hello"));
        assert!(added.iter().any(|l| l.contains("hello")));
    }

    /// Diff：缩进不一致时按逐行 trim 归一化命中，并保留原文缩进。
    #[test]
    fn diff_indent_tolerant_match() {
        let original = "def main():\n    x = 1\n    print(x)\n";
        let patches = vec![("x = 1\nprint(x)".to_string(), "x = 2\nprint(x)".to_string())];
        let (body, _, failed) = super::apply_patches(original, &patches);
        assert!(failed.is_empty(), "{failed:?}");
        assert!(body.contains("    x = 2"), "{body}");
    }

    /// Diff：SEARCH 找不到时必须报失败，交给上层降级「输出完整代码」。
    #[test]
    fn diff_missing_snippet_reports_failure() {
        let original = "int main() { return 0; }\n";
        let patches = vec![("void setup()".to_string(), "void init()".to_string())];
        let (_, _, failed) = super::apply_patches(original, &patches);
        assert_eq!(failed.len(), 1);
        assert!(failed[0].contains("setup"));
    }

    /// 端到端：Python Diff 落盘并回传打补丁后的完整源码。
    #[tokio::test]
    async fn write_code_applies_python_diff() {
        let dir = std::env::temp_dir().join(format!("wte_diff_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src/main.py"),
            "def main():\n    print(1)\n\nif __name__ == \"__main__\":\n    main()\n",
        )
        .unwrap();
        let diff = "<<<<<<< SEARCH\n    print(1)\n=======\n    print(2)\n>>>>>>> REPLACE\n";
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            diff.to_string(),
            Some("python".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let d = r.diff.expect("应返回 Diff 结果");
        assert_eq!(d.applied, 1);
        assert!(d.new_code.contains("print(2)"));
        assert!(dir.join("src/main.py.bak").is_file());
        assert!(std::fs::read_to_string(dir.join("src/main.py"))
            .unwrap()
            .contains("print(2)"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端回归（真实 g++）：网关返回 main.cpp + math_utils.h + math_utils.cpp 时，
    /// 三个文件必须全部落盘 → 递归收集到 2 个翻译单元 → 一条 g++ 命令编译成功。
    /// 这是「多文件工程编译失败」的直接回归用例（旧实现只保留最后一个代码块，math_utils.cpp 直接丢失）。
    #[tokio::test]
    async fn multi_file_reply_writes_all_files_and_compiles() {
        let dir = std::env::temp_dir().join(format!("wte_multi_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let reply = "\
这是三个文件。

```cpp
// filename=src/main.cpp
#include <iostream>
#include \"math_utils.h\"

int main() {
    std::cout << add(2, 3) << std::endl;
    return 0;
}
```

```cpp
// filename=src/math_utils.h
#pragma once
int add(int a, int b);
```

```cpp
// filename=src/math_utils.cpp
#include \"math_utils.h\"
int add(int a, int b) { return a + b; }
```
";
        let code = crate::brain::extract_cpp(reply).expect("多文件回复应能提取");
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code,
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        assert_eq!(r.files.len(), 3, "三个文件都要落盘：{:?}", r.files);
        for f in ["main.cpp", "math_utils.h", "math_utils.cpp"] {
            assert!(dir.join("src").join(f).is_file(), "缺少 {f}");
        }

        let sources = crate::security::collect_sources(&dir);
        assert_eq!(sources.len(), 2, "应收集到 2 个 .cpp（.h 不单独编译）");

        // 真实 g++：找不到内置 MinGW（CI/别的机器）就跳过编译断言，逻辑断言已覆盖
        let Some(gpp) = bundled_gpp() else {
            eprintln!("[skip] 未找到内置 MinGW，跳过真实编译断言");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let out = dir.join("dist").join("multi.exe");
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        let mut cmd = std::process::Command::new(&gpp);
        cmd.env("PATH", {
            let bin = gpp.parent().unwrap();
            let mut p = vec![bin.to_path_buf()];
            if let Some(old) = std::env::var_os("PATH") {
                p.extend(std::env::split_paths(&old));
            }
            std::env::join_paths(p).unwrap_or_default()
        });
        cmd.args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
        ]);
        cmd.args(["-finput-charset=UTF-8", "-fexec-charset=GBK"]);
        for inc in crate::security::collect_include_dirs(&dir) {
            cmd.arg("-I").arg(inc);
        }
        for s in &sources {
            cmd.arg(s);
        }
        cmd.arg("-o").arg(&out).current_dir(&dir);
        let res = cmd.output().expect("g++ 启动失败");
        assert!(
            res.status.success(),
            "多文件编译必须成功，stderr=\n{}",
            String::from_utf8_lossy(&res.stderr)
        );
        assert!(out.is_file(), "必须产出 exe");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 拿真实网关回复（WTE_REPLY_FILE 指向保存的模型正文）跑完整链路：
    /// 提取 → 落盘 → 递归收集 → 真实 g++。默认 ignore，手动触发：
    ///   WTE_REPLY_FILE=/tmp/reply.txt cargo test --lib live_gateway_reply -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "requires-toolchain: 需要 WTE_REPLY_FILE + 真实 g++"]
    async fn live_gateway_reply_pipeline() {
        let Ok(reply_path) = std::env::var("WTE_REPLY_FILE") else {
            eprintln!("[skip] 未设置 WTE_REPLY_FILE");
            return;
        };
        let reply = std::fs::read_to_string(&reply_path).expect("读取回复失败");
        let dir = std::env::temp_dir().join(format!("wte_live_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let code = crate::brain::extract_cpp(&reply).expect("网关回复应能提取代码");
        eprintln!("--- 提取结果 ---\n{code}\n---");

        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code,
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let written: Vec<String> = r.files.iter().map(|f| f.path.replace('\\', "/")).collect();
        eprintln!("--- 落盘文件 ---\n{}\n---", written.join("\n"));
        assert!(
            written.iter().any(|p| p.ends_with("main.cpp")),
            "缺 main.cpp"
        );
        assert!(
            written.iter().any(|p| p.ends_with("math_utils.h")),
            "缺 math_utils.h"
        );
        assert!(
            written.iter().any(|p| p.ends_with("math_utils.cpp")),
            "缺 math_utils.cpp"
        );

        let sources = crate::security::collect_sources(&dir);
        eprintln!(
            "--- 编译单元 ---\n{}",
            sources
                .iter()
                .map(|p| p.strip_prefix(&dir).unwrap().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert_eq!(sources.len(), 2, "应有两个 .cpp");

        let gpp = bundled_gpp().expect("未找到内置 MinGW");
        let out = dir.join("dist").join("live.exe");
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        let mut cmd = std::process::Command::new(&gpp);
        cmd.env("PATH", {
            let mut p = vec![gpp.parent().unwrap().to_path_buf()];
            if let Some(old) = std::env::var_os("PATH") {
                p.extend(std::env::split_paths(&old));
            }
            std::env::join_paths(p).unwrap_or_default()
        });
        cmd.args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
        ]);
        cmd.args(["-finput-charset=UTF-8", "-fexec-charset=GBK"]);
        for inc in crate::security::collect_include_dirs(&dir) {
            cmd.arg("-I").arg(inc);
        }
        for s in &sources {
            cmd.arg(s);
        }
        cmd.arg("-o").arg(&out).current_dir(&dir);
        let res = cmd.output().expect("g++ 启动失败");
        let stderr = String::from_utf8_lossy(&res.stderr);
        eprintln!("--- g++ stderr ---\n{stderr}\n---");
        assert!(res.status.success(), "真实用例编译失败：\n{stderr}");
        assert!(out.is_file(), "未产出 exe");
        // 跑一下产物，确认输出正确
        let run = std::process::Command::new(&out).output().expect("运行失败");
        eprintln!("--- 运行输出 ---\n{}", String::from_utf8_lossy(&run.stdout));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 内置 MinGW 的 g++.exe（用户机器上由工具链管理器安装）
    fn bundled_gpp() -> Option<std::path::PathBuf> {
        let base = dirs::data_dir()?.join("WebToExeLhm").join("toolchains");
        let entries = std::fs::read_dir(base).ok()?;
        for e in entries.flatten() {
            let g = e.path().join("bin").join("g++.exe");
            if g.is_file() {
                return Some(g);
            }
        }
        None
    }

    /// 代码嗅探：不信任技能声明，纯 C++ 代码无论声明成什么语言都按 C++ 处理。
    #[test]
    fn sniff_language_overrides_stale_skill() {
        let cpp = r#"
#include <windows.h>
int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int n) {
    MessageBox(NULL, "hi", "demo", MB_OK);
    return 0;
}
"#;
        assert_eq!(super::sniff_code_language(cpp), Some("cpp"));
        let html = "<!DOCTYPE html>\n<html><body>hi</body></html>";
        assert_eq!(super::sniff_code_language(html), Some("html"));
        let py = "import os\n\ndef main():\n    print(os.name)\n";
        assert_eq!(super::sniff_code_language(py), Some("python"));
        // JS 工程里的 import/=> 不能被误判成 Python
        let js = "import React from 'react';\nconst App = () => <div />;";
        assert_eq!(super::sniff_code_language(js), None);
    }

    /// C++ 里内嵌 HTML 字符串（例如把网页模板塞进 R"HTML(...)"）：
    /// `#include` 仍是强特征，HTML 标记不能反过来劫持校验规则。
    #[test]
    fn cpp_with_embedded_html_is_still_cpp() {
        let code = r#"
#include <string>
const char* page = R"HTML(<!DOCTYPE html><html><body>hi</body></html>)HTML";
int main() { return 0; }
"#;
        assert_eq!(super::sniff_code_language(code), Some("cpp"));
    }

    /// 抓取结果带 BOM / `# include` 带空格：同样必须判成 C++，不能被当成 HTML。
    #[test]
    fn cpp_directive_with_bom_and_space() {
        let code = "\u{feff}#  include <iostream>\nint value = 0;";
        assert_eq!(super::sniff_code_language(code), Some("cpp"));
    }

    /// 端到端：技能残留为 H5，但网页回传的是纯 C++ —— 必须按 C++ 落盘，
    /// 绝不能拿 HTML 完整性体检去拦截（「缺少 <html>」的假报错）。
    #[tokio::test]
    async fn cpp_code_written_even_when_skill_says_html() {
        let dir = std::env::temp_dir().join(format!("wte_sniff_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let code = r#"
#include <windows.h>
int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR cmd, int show) {
    MessageBox(NULL, "hello", "demo", MB_OK);
    return 0;
}
"#;
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code.to_string(),
            Some("html".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(dir.join("src/main.cpp").is_file(), "应按 C++ 写入 main.cpp");
        assert!(
            !dir.join("src/index.html").is_file(),
            "不应误写成 index.html"
        );
        assert!(r.entry_path.ends_with("main.cpp"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真机 11-20 22:32 回归：C++ 技能抓到上一轮残留的 HTML，
    /// 必须直接报 LANG_MISMATCH 且不落盘（否则会写成 index.html，C++ 门禁空转 3 次熔断）。
    #[tokio::test]
    async fn cpp_skill_rejects_html_content_without_writing() {
        let dir = std::env::temp_dir().join(format!("wte_langmix_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let html = "<!DOCTYPE html><html><body><h1>大屏时钟</h1></body></html>";
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            html.to_string(),
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "LANG_MISMATCH");
        assert!(
            !dir.join("src/index.html").is_file() && !dir.join("src/main.cpp").is_file(),
            "语言错配时不得写入任何入口文件"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：C++ 代码里带 `<html>` 字符串 + 技能声明 html ——
    /// 仍必须按 C++ 落盘，绝不能让 HTML 文档标记反过来触发 HTML 完整性体检。
    #[tokio::test]
    async fn cpp_with_html_string_never_validated_as_html() {
        let dir = std::env::temp_dir().join(format!("wte_sniff_html_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let code = r#"
#include <string>
const char* page = R"HTML(<!DOCTYPE html><html><body>hi</body></html>)HTML";
int main() { return 0; }
"#;
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code.to_string(),
            Some("html".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            dir.join("src/main.cpp").is_file(),
            "含 #include 必须按 C++ 落盘"
        );
        assert!(!dir.join("src/index.html").is_file(), "不得把 C++ 写成网页");
        assert!(r.entry_path.ends_with("main.cpp"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：Diff 未命中必须返回 DIFF_FALLBACK_FULL，且不改动原文件。
    #[tokio::test]
    async fn write_code_diff_miss_keeps_original() {
        let dir = std::env::temp_dir().join(format!("wte_diffmiss_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let original = "def main():\n    print(1)\n\nif __name__ == \"__main__\":\n    main()\n";
        std::fs::write(dir.join("src/main.py"), original).unwrap();
        let diff = "<<<<<<< SEARCH\n    print(999)\n=======\n    print(2)\n>>>>>>> REPLACE\n";
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            diff.to_string(),
            Some("python".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "DIFF_FALLBACK_FULL");
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.py")).unwrap(),
            original
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- HTTP 头清洗 & charset 强制注入 ----------

    /// 用户真实污染场景：AI 把 HTTP Content-Type 当代码头部输出。
    #[test]
    fn strip_http_headers_removes_content_type_prefix() {
        let dirty = "Content-Type: text/html\n\n<!DOCTYPE html>\n<html>ok</html>";
        let clean = super::strip_http_headers(dirty);
        assert!(
            !clean.starts_with("Content-Type"),
            "HTTP 头应被剥掉，实际：{}",
            &clean[..clean.len().min(50)]
        );
        assert!(clean.starts_with("<!DOCTYPE html>"));
        assert!(clean.contains("<html>ok</html>"));
    }

    /// 完整 HTTP/1.1 状态行 + 多行头部 + HTML 正文
    #[test]
    fn strip_http_headers_handles_full_response() {
        let dirty = "\
HTTP/1.1 200 OK
Content-Type: text/html
Content-Length: 1234
Server: nginx

<!DOCTYPE html>
<html><head></head><body>你好世界</body></html>";
        let clean = super::strip_http_headers(dirty);
        assert!(clean.starts_with("<!DOCTYPE html>"));
        assert!(clean.contains("你好世界"));
        // 不会误删 HTML 里真的出现 "Content-Type" 字样的情况（因为只有头部段空行后才触发）
    }

    /// 正常 HTML（没有 HTTP 头污染）应原样返回
    #[test]
    fn strip_http_headers_ignores_clean_html() {
        let clean = "<!DOCTYPE html>\n<html><body>pure</body></html>";
        assert_eq!(super::strip_http_headers(clean), clean);
    }

    /// C++ 代码里的 `Content-Type` 字符串常量不应被误删（只有跟空行 + HTML 标签组合才触发）
    #[test]
    fn strip_http_headers_leaves_cpp_strings_alone() {
        let cpp = "#include <iostream>\nconst char* ct = \"Content-Type: text/html\";\nint main(){return 0;}";
        assert_eq!(super::strip_http_headers(cpp), cpp);
    }

    /// HTML 已存在 charset=UTF-8 时确保它在 <head> 最前
    #[test]
    fn ensure_charset_utf8_moves_existing_to_head_front() {
        let html = r#"<!DOCTYPE html>
<html>
<head>
<title>打地鼠</title>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width">
</head>
<body></body>
</html>"#;
        let out = super::ensure_charset_utf8(html);
        let head_end = out.find("<head>").unwrap() + "<head>".len();
        // head 之后紧跟着就是 charset meta（可能有换行和缩进，但下一个标签就是它）
        let after_head = &out[head_end..];
        assert!(
            after_head.contains("<meta charset=\"UTF-8\">"),
            "charset meta 必须在 <head> 之后可见，实际：{after_head}"
        );
        // title 应该在 charset 之后
        let charset_idx = out.find("charset=\"UTF-8\"").unwrap();
        let title_idx = out.find("<title>").unwrap();
        assert!(charset_idx < title_idx, "charset 必须在 title 之前");
    }

    /// 完全没有 charset meta 时注入到 <head> 之后
    #[test]
    fn ensure_charset_utf8_injects_when_missing() {
        let html = "<!DOCTYPE html>\n<html>\n<head>\n<title>no charset</title>\n</head>\n<body></body>\n</html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("<meta charset=\"UTF-8\">"));
        let head_end = out.find("<head>").unwrap() + "<head>".len();
        let after_head = &out[head_end..];
        assert!(
            after_head.starts_with("\n    <meta charset=\"UTF-8\">"),
            "charset 应紧跟 <head>，实际：{}",
            &after_head[..40.min(after_head.len())]
        );
    }

    // ---------- 控制台 UTF-8 注入 ----------

    /// 典型控制台程序：注入 windows.h + cstdlib + 代码页 API 到 main 首行
    #[test]
    fn ensure_console_utf8_injects_into_plain_console_app() {
        let code = "#include <iostream>\nint main() {\n    std::cout << \"打地鼠\" << std::endl;\n    return 0;\n}\n";
        let out = super::ensure_console_utf8(code);
        assert!(out.contains("#include <windows.h>"));
        assert!(
            out.contains("#include <cstdlib>"),
            "system() 需要 <cstdlib>"
        );
        let main = out.find("int main").unwrap();
        let cp = out.find("SetConsoleOutputCP(CP_UTF8)").unwrap();
        assert!(cp > main, "注入点必须在 main 之后");
        // 注入语句必须在函数体第一个 { 之后、其余逻辑之前
        let brace = out[main..].find('{').unwrap() + main;
        assert!(cp > brace);
        let first_stmt = out[brace + 1..].trim_start();
        assert!(
            first_stmt.starts_with("SetConsoleOutputCP(CP_UTF8)"),
            "必须是 main 第一条语句"
        );
        // 不再依赖外部 chcp（PATH 被裁剪时会找不到）
        assert!(!out.contains("system(\"chcp"), "out={out}");
    }

    /// 代码页设置幂等（新写法或旧版 chcp 注入都不再重复处理）；纯英文程序不动
    #[test]
    fn ensure_console_utf8_idempotent() {
        let chcp = "#include <cstdlib>\n#include <windows.h>\nint main() {\n    system(\"chcp 65001 > nul\");\n    printf(\"中文\");\n}\n";
        assert_eq!(super::ensure_console_utf8(chcp), chcp);
        // 已手写 SetConsoleOutputCP 的代码不再追加
        let legacy = "#include <windows.h>\nint main() {\n    SetConsoleOutputCP(65001);\n    printf(\"中文\");\n}\n";
        assert_eq!(super::ensure_console_utf8(legacy), legacy);
        // 纯英文程序不动
        let once = super::ensure_console_utf8("#include <iostream>\nint main() { return 0; }\n");
        assert_eq!(super::ensure_console_utf8(&once), once);
    }

    /// GUI 程序（WinMain / CreateWindow）不应被注入（它们没有控制台）
    #[test]
    fn ensure_console_utf8_skips_gui_programs() {
        let gui = "#include <windows.h>\nint WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { return 0; }\n";
        assert_eq!(super::ensure_console_utf8(gui), gui);
        let gui2 =
            "int main() { CreateWindow(L\"w\", L\"w\", 0, 0, 0, 100, 100, 0, 0, 0, 0); return 0; }";
        let out = super::ensure_console_utf8(gui2);
        assert!(
            !out.contains("SetConsoleOutputCP"),
            "含 CreateWindow 的 GUI 程序不注入"
        );
    }

    // ---------- 控制台防秒退 / GUI 消息循环兜底 ----------

    #[test]
    fn ensure_no_fast_exit_injects_pause_before_return() {
        let code =
            "#include <iostream>\nint main() {\n    std::cout << \"hi\";\n    return 0;\n}\n";
        let out = super::ensure_no_fast_exit(code).expect("应注入 pause");
        assert!(out.contains("#include <cstdlib>"), "必须补 system 的声明头");
        let pause = out.find("system(\"pause\")").unwrap();
        let ret = out.find("return 0;").unwrap();
        assert!(pause < ret, "pause 必须在 return 0; 之前");
    }

    #[test]
    fn ensure_no_fast_exit_is_idempotent_and_skips_blocking() {
        let held = "int main() {\n    system(\"pause\");\n    return 0;\n}\n";
        assert!(
            super::ensure_no_fast_exit(held).is_none(),
            "已有 pause 不再注入"
        );
        let cin_get = "int main() { std::cout << \"x\"; std::cin.get(); return 0; }";
        assert!(
            super::ensure_no_fast_exit(cin_get).is_none(),
            "cin.get 已是阻塞代码"
        );
        let input = "int main() { int x; std::cin >> x; return 0; }";
        assert!(
            super::ensure_no_fast_exit(input).is_none(),
            "cin >> 已是阻塞代码"
        );
        let gui = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { return 0; }";
        assert!(
            super::ensure_no_fast_exit(gui).is_none(),
            "GUI 不注入 pause"
        );
        assert!(
            super::ensure_no_fast_exit("int add(int a,int b){return a+b;}").is_none(),
            "无 main 不注入"
        );
    }

    #[test]
    fn ensure_no_fast_exit_only_touches_main_body() {
        let code = "int helper() { return 0; }\nint main() {\n    return 0;\n}\nint after() { return 0; }\n";
        let out = super::ensure_no_fast_exit(code).expect("应注入");
        let first_ret = out.find("int main").unwrap();
        let pause = out.find("system(\"pause\")").unwrap();
        assert!(pause > first_ret, "只能改 main，不能改前面的 helper");
    }

    #[test]
    fn gui_missing_message_loop_flags_winmain_without_loop() {
        let bad = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { CreateWindow(\"w\",\"w\",0,0,0,0,0,0,0,0,0,0); return 0; }";
        assert!(super::gui_missing_message_loop(bad), "缺消息循环必须打回");
        let good = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { MSG m; while (GetMessage(&m, 0, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); } return 0; }";
        assert!(!super::gui_missing_message_loop(good), "标准消息循环通过");
        assert!(
            !super::gui_missing_message_loop("int main(){return 0;}"),
            "控制台程序不检查"
        );
        let dlg = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { DialogBox(h, 0, 0, 0); return 0; }";
        assert!(
            !super::gui_missing_message_loop(dlg),
            "DialogBox 自带模态循环"
        );
    }

    /// M3 视觉质量铁律门禁：裸窗口必须打回，合规窗口通过，控制台/非窗口跳过
    #[test]
    fn gui_ui_quality_gaps_flags_bare_window_and_passes_compliant() {
        // 裸窗口：只有 WinMain + CreateWindow，没有图标/背景/圆角/字体 → 4 项全缺
        let bare = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { \
            WNDCLASSEXW wc={sizeof(wc)}; RegisterClassExW(&wc); \
            HWND w=CreateWindowExW(0,L\"w\",L\"w\",0,0,0,0,0,0,0,0,0,0); \
            MSG m; while(GetMessage(&m,0,0,0)){TranslateMessage(&m);DispatchMessage(&m);} return 0; }";
        let gaps = super::gui_ui_quality_gaps(bare);
        assert!(
            gaps.iter().any(|g| g.contains("图标")),
            "裸窗口必须报图标缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("背景")),
            "裸窗口必须报背景缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("圆角")),
            "裸窗口必须报圆角缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("字体")),
            "裸窗口必须报字体缺失，got {:?}",
            gaps
        );

        // 合规窗口：图标+背景+圆角+字体全齐 → 通过
        let compliant = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { \
            WNDCLASSEXW wc={sizeof(wc)}; wc.hIcon=LoadIcon(h,MAKEINTRESOURCE(1)); wc.hIconSm=LoadIcon(h,MAKEINTRESOURCE(1)); \
            HWND w=CreateWindowExW(0,L\"w\",L\"w\",0,0,0,0,0,0,0,0,0,0); \
            HRGN r=CreateRoundRectRgn(0,0,521,381,28,28); SetWindowRgn(w,r,TRUE); \
            HFONT f=CreateFont(-18,0,0,0,FW_BOLD,0,0,0,GB2312_CHARSET,0,0,CLEARTYPE_QUALITY,0,L\"微软雅黑\"); \
            SendMessage(w,WM_SETFONT,(WPARAM)f,TRUE); \
            HBRUSH b=CreateSolidBrush(RGB(248,250,252)); \
            case WM_ERASEBKGND: FillRect((HDC)wParam,0,b); return 1; \
            case WM_CTLCOLORSTATIC: SetBkColor((HDC)wParam,RGB(248,250,252)); return (LRESULT)b; \
            MSG m; while(GetMessage(&m,0,0,0)){TranslateMessage(&m);DispatchMessage(&m);} return 0; }";
        let good = super::gui_ui_quality_gaps(compliant);
        assert!(good.is_empty(), "合规窗口不应有缺口，got {:?}", good);

        // 控制台程序：不检查
        assert!(
            super::gui_ui_quality_gaps("int main(){return 0;}").is_empty(),
            "控制台跳过"
        );
        // 对话框程序：没有 CreateWindow，跳过窗口门禁
        let dlg = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { DialogBox(h,0,0,0); return 0; }";
        assert!(super::gui_ui_quality_gaps(dlg).is_empty(), "对话框跳过");
    }

    // ---------- GUI 美化物理注入：锚点鲁棒性 ----------

    /// 典型大模型产物：多行 CreateWindowEx、hInst 命名、两行式 WndProc、WM_CREATE 无花括号。
    const GUI_FIXTURE: &str = r#"#include <windows.h>

LRESULT CALLBACK WndProc(HWND hWnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_CREATE:
        break;
    case WM_DESTROY:
        PostQuitMessage(0);
        break;
    default:
        return DefWindowProc(hWnd, msg, wParam, lParam);
    }
    return 0;
}

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int nCmdShow) {
    WNDCLASSEXW wc = { sizeof(wc) };
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    RegisterClassExW(&wc);
    HWND hWnd = CreateWindowExW(
        0, L"Demo", L"Demo",
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT, 640, 420,
        NULL, NULL, hInst, NULL);
    ShowWindow(hWnd, nCmdShow);
    UpdateWindow(hWnd);
    MSG m;
    while (GetMessage(&m, NULL, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); }
    return 0;
}
"#;

    /// 多行 CreateWindowEx 必须在整条语句的 `;` 之后插入，且变量名取自源码（hWnd / hInst）
    #[test]
    fn inject_icon_uses_extracted_names_and_statement_end() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(
            super::inject_hicon(&mut code),
            "wc.hInstance 锚点存在，应注入成功"
        );
        assert!(
            super::inject_wm_seticon(&mut code),
            "多行 CreateWindowEx 应能定位语句结尾"
        );
        assert!(
            code.contains("wc.hIcon   = LoadIcon(hInst, MAKEINTRESOURCE(1));"),
            "类变量/实例变量必须来自源码，got:\n{code}"
        );
        assert!(
            code.contains("SendMessage(hWnd, WM_SETICON, ICON_BIG"),
            "hwnd 必须来自源码，got:\n{code}"
        );
        let semi = code.find("NULL, NULL, hInst, NULL);").expect("调用结尾");
        let icon = code.find("SendMessage(hWnd, WM_SETICON, ICON_BIG").unwrap();
        assert!(icon > semi, "WM_SETICON 不能插进参数表中间，got:\n{code}");
        assert!(
            icon < code.find("ShowWindow").unwrap(),
            "图标必须在使用前设置"
        );
        assert!(!super::braces_unbalanced(&code), "注入后花括号必须仍配平");
    }

    /// 没有 ShowWindow/UpdateWindow 锚点时放弃（绝不把语句追加到文件末尾）
    #[test]
    fn inject_round_rgn_skips_without_anchor() {
        let original = GUI_FIXTURE
            .replace("ShowWindow(hWnd, nCmdShow);", "")
            .replace("UpdateWindow(hWnd);", "");
        let mut code = original.clone();
        assert!(!super::inject_round_rgn(&mut code), "无锚点必须返回 false");
        assert_eq!(code, original, "无锚点时源码必须原样返回");
    }

    /// 圆角注入点必须在 ShowWindow 之前，且用 GetClientRect 取真实客户区（不再猜宽高）
    #[test]
    fn inject_round_rgn_inserts_before_show_window() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_round_rgn(&mut code));
        let rgn = code
            .find("SetWindowRgn(hWnd, CreateRoundRectRgn(0, 0, __wte_rc.right + 1, __wte_rc.bottom + 1, 28, 28), TRUE);")
            .unwrap_or_else(|| panic!("got:\n{code}"));
        assert!(rgn < code.find("ShowWindow").unwrap());
        assert!(code.contains("GetClientRect(hWnd, &__wte_rc);"));
        assert!(!super::braces_unbalanced(&code));
    }

    /// WM_CREATE 没写花括号时，static HFONT 必须被 `{}` 包住，且 SendMessage 用 WndProc 的形参名
    #[test]
    fn inject_font_wraps_case_in_block() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_yahei_font(&mut code));
        assert!(
            code.contains("SendMessage(hWnd, WM_SETFONT, (WPARAM)__wte_font, TRUE);"),
            "got:\n{code}"
        );
        let comment = code.find("// WebToExeLhm 自动注入：微软雅黑字体").unwrap();
        let after_comment = code[comment..].find('\n').unwrap() + comment + 1;
        assert!(
            code[after_comment..].trim_start().starts_with('{'),
            "static 必须紧跟花括号块，got:\n{code}"
        );
        assert!(!super::braces_unbalanced(&code));
    }

    /// 背景刷 case 必须自带刷子（不引用外部未声明符号），且都插在 default: 之前
    #[test]
    fn inject_brush_cases_are_self_contained() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_bg_brush(&mut code));
        assert!(
            code.contains("static HBRUSH __wte_bg = CreateSolidBrush(RGB(248, 250, 252));"),
            "got:\n{code}"
        );
        assert!(
            !code.contains("__wte_bgbrush"),
            "不得再引用未声明的旧刷子符号，got:\n{code}"
        );
        let create = code.find("static HBRUSH __wte_bg = ").unwrap();
        let used = code.find("FillRect((HDC)wParam, NULL, __wte_bg);").unwrap();
        assert!(create < used, "必须先创建刷子再使用");
        let default = code.find("default:").unwrap();
        assert!(code.find("case WM_ERASEBKGND:").unwrap() < default);
        assert!(code.find("case WM_CTLCOLORSTATIC:").unwrap() < default);
        assert!(!super::braces_unbalanced(&code));
    }

    /// switch 没有 default: 时放弃注入（不插到 switch 末尾猜位置）
    #[test]
    fn inject_brush_cases_require_default_label() {
        let original = GUI_FIXTURE.replace("default:", "// otherwise");
        let mut code = original.clone();
        assert!(
            !super::inject_bg_brush(&mut code),
            "无 default 必须返回 false"
        );
        assert_eq!(code, original);
    }

    /// CreateWindowEx 返回值没有赋给变量时，hwnd / 圆角都放弃注入（不硬编码 hwnd）
    #[test]
    fn inject_skips_when_hwnd_not_assigned() {
        let original = r#"int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE, LPSTR, int) {
    WNDCLASSEXW wc = { sizeof(wc) };
    wc.hInstance = hInstance;
    RegisterClassExW(&wc);
    CreateWindowExW(0, L"a", L"a", 0, 0, 0, 640, 420, NULL, NULL, hInstance, NULL);
    ShowWindow(GetActiveWindow(), 1);
    return 0;
}
"#;
        let mut code = original.to_string();
        assert!(
            !super::inject_wm_seticon(&mut code),
            "无赋值左侧变量必须放弃"
        );
        assert!(!super::inject_round_rgn(&mut code), "同上");
        assert_eq!(code, original);
    }

    /// 端到端：四项美化全部注入成功、无 WARN、注入后大括号仍配平
    #[test]
    fn inject_gui_beautifiers_end_to_end_keeps_braces_balanced() {
        let (out, msgs) = super::inject_gui_beautifiers(GUI_FIXTURE);
        let fixes = msgs.iter().filter(|m| m.starts_with("[FIX]")).count();
        assert_eq!(fixes, 4, "四项美化都应注入成功，got {msgs:?}");
        assert!(
            !msgs.iter().any(|m| m.starts_with("[WARN]")),
            "不应有 WARN，got {msgs:?}"
        );
        assert!(!super::braces_unbalanced(&out), "got:\n{out}");
        assert!(out.contains("loadicon") || out.contains("LoadIcon"));
        assert!(out.contains("SetWindowRgn"));
        assert!(out.contains("CreateFont"));
        assert!(out.contains("WM_ERASEBKGND"));
    }

    /// winsock2.h 必须排在 windows.h 之前
    #[test]
    fn windows_include_respects_winsock_order() {
        let code = "#include <winsock2.h>\n#include <ws2tcpip.h>\nint main() { return 0; }\n";
        let out = super::add_windows_include(code);
        let ws2 = out.find("#include <winsock2.h>").unwrap();
        let win = out.find("#include <windows.h>").unwrap();
        assert!(win > ws2, "windows.h 必须在 winsock2.h 之后");
    }

    // ---------- 非 Windows 代码拦截 ----------

    #[test]
    fn detect_linux_only_catches_unistd_and_pthread() {
        assert_eq!(
            super::detect_linux_only("#include <unistd.h>\nint main(){}"),
            Some("<unistd.h>".to_string())
        );
        assert_eq!(
            super::detect_linux_only("#include <pthread.h>\nint main(){}"),
            Some("<pthread.h>".to_string())
        );
        assert_eq!(
            super::detect_linux_only("#include <sys/select.h>\nint main(){}"),
            Some("<sys/select.h>".to_string())
        );
        // 泛化的 sys/ 头文件同样拦截
        assert_eq!(
            super::detect_linux_only("#include <sys/time.h>\nint main(){}"),
            Some("<sys/time.h>".to_string())
        );
    }

    #[test]
    fn detect_linux_only_allows_windows_and_sys_stat() {
        let ok = "#include <iostream>\n#include <windows.h>\n#include <sys/stat.h>\nint main(){}\n";
        assert_eq!(super::detect_linux_only(ok), None);
    }

    // ---------- ANSI 转义符剔除 ----------

    #[test]
    fn strip_ansi_removes_all_escape_forms() {
        let code = concat!(
            "#include <iostream>\n",
            "int main() {\n",
            "    std::cout << \"\\033[2J\\033[H\" << std::endl;\n",
            "    std::cout << \"\\x1b[1;32m绿色\\x1b[0m\" << std::endl;\n",
            "    std::cout << \"打地鼠\" << std::endl;\n",
            "    return 0;\n}\n"
        );
        let out = super::strip_ansi_escapes(code);
        assert!(!out.contains("\\033["));
        assert!(!out.contains("\\x1b["));
        assert!(!out.contains("[2J"));
        assert!(!out.contains("[1;32m"));
        // 中文与正常代码必须原样保留
        assert!(out.contains("打地鼠"));
        assert!(out.contains("绿色"));
        assert!(out.contains("#include <iostream>"));
    }

    /// 真实 ESC 字节序列（0x1B 0x5B）也要被剔除
    #[test]
    fn strip_ansi_removes_real_esc_bytes() {
        let code = "int main(){ printf(\"\u{1b}[2J\"); return 0; }";
        let out = super::strip_ansi_escapes(code);
        assert!(!out.contains('\u{1b}'));
        assert!(out.contains("printf(\"\""));
    }

    // ---------- H5 页面完整性 / CSA 防护 ----------

    /// <script> 未闭合（AI 输出被截断）必须拒绝落盘，否则 UI 正常但按钮全失效
    #[test]
    fn html_incomplete_script_is_rejected() {
        let truncated = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>.hole{}</style></head><body><button id=\"b\">打</button><script>document.getElementById('b').onclick=funct";
        assert!(super::html_fatal_problem(truncated).is_some());
    }

    #[test]
    fn html_complete_page_passes() {
        let ok = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>.a{}</style></head><body><button>打</button><script>var a=1;</script></body></html>";
        assert!(super::html_fatal_problem(ok).is_none());
    }

    /// BUG 复现：JS 内容里出现 `<script` 字样（动态加载脚本的常见写法），
    /// 旧实现用 `matches("<script").count()` 子串计数，把 JS 字符串里的
    /// `<script src="...">` 误计为开标签 → 虚增 script_open → 误报「未闭合」。
    /// 完整页面（含 </script></body></html>）被拒绝，导致 500 行 HTML 编译不了。
    #[test]
    fn html_script_literal_in_js_is_not_false_positive() {
        let html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body>\
<button id=\"b\">打</button>\
<script>\
  // 动态注入脚本：JS 字符串里出现 <script 字样\
  var s = '<script src=\"https://cdn.example/x.js\"></' + 'script>';\
  document.write(s);\
</script>\
</body></html>";
        assert!(
            super::html_fatal_problem(html).is_none(),
            "JS 内容含 <script 字样不应误报「未闭合 <script>」"
        );
    }

    /// 缺少 </html> 说明输出被截断：必须拒绝落盘，等待/重试
    #[test]
    fn html_missing_closing_html_is_rejected() {
        let page = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body><script>var a=1;</script></body>";
        assert!(super::html_fatal_problem(page).is_some());
    }

    /// 纯 C++ 残片（没有任何 HTML 结构）不能被当成 index.html 写入
    #[test]
    fn non_html_content_is_rejected() {
        let cpp = "#include <iostream>\nint main(){ std::cout << 1; }";
        assert!(super::html_fatal_problem(cpp).is_some());
    }

    /// C++ 外壳包裹的 HTML：必须抠出最内层网页代码，丢弃 C++ 垃圾
    #[test]
    fn cpp_wrapped_html_is_unwrapped() {
        let wrapped = "#include <iostream>\nint main() {\n  std::cout << R\"HTML(<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body><button>打</button><script>var a=1;</script></body></html>)\" << std::endl;\n  return 0;\n}";
        let out = super::unwrap_html_from_cpp(wrapped);
        assert!(out.starts_with("<!DOCTYPE html>"));
        assert!(out.ends_with("</html>"));
        assert!(!out.contains("#include"));
        assert!(!out.contains("int main"));
        assert!(super::html_fatal_problem(&out).is_none());
    }

    /// 纯 HTML（没有 C++ 外壳）不得被解包逻辑改动
    #[test]
    fn plain_html_is_not_touched_by_unwrap() {
        let html = "<!DOCTYPE html><html><body><script>var s=\"#include\";</script></body></html>";
        assert_eq!(super::unwrap_html_from_cpp(html), html);
    }

    /// JS 里的 charset= 文本不能被当成 meta charset 修改（旧实现会改坏脚本）
    #[test]
    fn charset_inside_script_is_never_touched() {
        let html = "<!DOCTYPE html><html><head><title>t</title><script>document.charset='gbk';var x=\"charset=gbk\";</script></head><body></body></html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("document.charset='gbk'"));
        assert!(out.contains("var x=\"charset=gbk\""));
        assert!(out.contains("<meta charset=\"UTF-8\">"));
    }

    /// 非 UTF-8 的 meta 会被整段替换为 UTF-8，且不残留旧值
    #[test]
    fn non_utf8_meta_is_replaced() {
        let html = "<!DOCTYPE html><html><head><meta charset=\"gb2312\"><title>t</title></head><body></body></html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("<meta charset=\"UTF-8\">"));
        assert!(!out.contains("gb2312"));
    }

    /// 错误浮层只注入一次，且插在 </body> 之前
    #[test]
    fn error_overlay_injected_once_before_body_end() {
        let html = "<!DOCTYPE html><html><body><script>var a=1;</script></body></html>";
        let once = super::inject_error_overlay(html);
        assert!(once.contains("__wte_err_overlay"));
        assert!(
            once.contains("addEventListener('error'")
                || once.contains("addEventListener('unhandledrejection'")
        );
        let pos_overlay = once.find("__wte_err_overlay").unwrap();
        let pos_body_end = once.rfind("</body>").unwrap();
        assert!(pos_overlay < pos_body_end, "浮层必须在 </body> 之前");
        // 二次处理不再重复注入
        let twice = super::inject_error_overlay(&once);
        assert_eq!(
            twice.matches("__wte_err_overlay").count(),
            once.matches("__wte_err_overlay").count()
        );
    }

    // ---------- 乱码运算符修复 ----------

    /// 计算器里的 ÷ × − 及其 GBK 乱码形式统一修成 ASCII 运算符
    #[test]
    fn mojibake_operators_are_replaced() {
        let html = "6 ÷ 3 = 2 | 6 梅 3 = 2 | 4 脳 5 = 20 | 4 × 5 | 5 − 2 | 4 鈭? 2";
        let out = super::fix_mojibake_symbols(html);
        assert_eq!(out.matches('/').count(), 2, "÷ 与乱码 梅 都要变成 /");
        assert_eq!(out.matches('*').count(), 2, "× 与乱码 脳 都要变成 *");
        assert_eq!(out.matches('-').count(), 2, "− 与乱码 鈭? 都要变成 -");
        assert!(!out.contains('梅'));
        assert!(!out.contains('脳'));
        assert!(!out.contains('÷'));
        assert!(!out.contains('×'));
    }

    /// 正常中文文本里的「梅花」不能被误伤
    #[test]
    fn mojibake_keeps_legit_chinese() {
        let html = "<p>梅花开了，梅子很好喝</p>";
        assert_eq!(super::fix_mojibake_symbols(html), html);
    }

    // ---------- C++ 控制台乱码拦截 ----------

    /// 源码里的全角/乱码运算符要修成 ASCII，否则 C++ 直接编译失败
    #[test]
    fn cpp_mojibake_operators_are_repaired() {
        let code = "int a = 6 梅 3; int b = 2 脳 4; int c = 5 鈭? 1;";
        let out = super::fix_mojibake_symbols(code);
        assert!(out.contains("6 / 3"));
        assert!(out.contains("2 * 4"));
        assert!(out.contains("5 - 1"));
    }

    /// 典型 GBK 乱码（鎵嬫満…）必须拒绝落盘，不能等到运行后才由探针发现
    #[test]
    fn cpp_mojibake_text_is_rejected() {
        let code = "#include <iostream>\nint main(){ std::cout << \"鎵嬫満鎵撳湴榧\"; }";
        let hit = super::cpp_mojibake_problem(code).expect("应当命中乱码特征");
        assert!(hit.contains("第 2 行"), "错误信息应带行号：{hit}");
    }

    /// 正常 UTF-8 中文文案不能被误判
    #[test]
    fn cpp_clean_chinese_is_accepted() {
        let code = "#include <iostream>\nint main(){ std::cout << \"手机打地鼠\"; }";
        assert!(super::cpp_mojibake_problem(code).is_none());
    }

    // ---------- MinGW 宽字符物理兜底 ----------

    /// 纯净 MinGW 不开 UNICODE：SetConsoleTitle(L"…") 的 L 必须被物理删掉。
    #[test]
    fn sanitize_mingw_wide_drops_l_prefix() {
        let code = "#include <windows.h>\nint main() {\n    SetConsoleTitle(L\"简易钢琴\");\n    return 0;\n}\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1);
        assert!(out.contains("SetConsoleTitle(\"简易钢琴\")"), "{out}");
        assert!(!out.contains("L\"简易钢琴\""), "{out}");
        // 中文必须完好（字节级删除 L 不能破坏 UTF-8）
        assert!(out.contains("简易钢琴"));
    }

    /// SetWindowText(L"…") 同样要删 L；但显式 .W 版本必须保留 L"字符串"。
    #[test]
    fn sanitize_mingw_wide_keeps_wide_suffix() {
        let code = "SetWindowText(hwnd, L\"标题\");\nSetWindowTextW(hwnd, L\"标题\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1, "只应修普通版本：{out}");
        assert!(out.contains("SetWindowText(hwnd, \"标题\")"), "{out}");
        assert!(out.contains("SetWindowTextW(hwnd, L\"标题\")"), "{out}");
    }

    /// 显式 A 版本也接受 const char*，L 前缀必须删。
    #[test]
    fn sanitize_mingw_wide_drops_l_for_ansi_suffix() {
        let code = "SetWindowTextA(hwnd, L\"标题\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1);
        assert!(out.contains("SetWindowTextA(hwnd, \"标题\")"), "{out}");
    }

    /// 不含宽字符前缀的代码必须原样返回，计数为 0。
    #[test]
    fn sanitize_mingw_wide_untouched_clean_code() {
        let code =
            "#include <iostream>\nint main() {\n    std::cout << \"hello\";\n    return 0;\n}\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    /// 多处同时命中：计数正确，全部被修。
    #[test]
    fn sanitize_mingw_wide_multiple_hits() {
        let code = "SetConsoleTitle(L\"A\");\nSetConsoleTitle(L\"简易钢琴\");\nSetWindowText(h, L\"B\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 3, "{out}");
        assert!(!out.contains("L\""), "{out}");
        assert!(out.contains("SetConsoleTitle(\"简易钢琴\")"), "{out}");
    }

    // ---------- 控制台 UTF-16 输出兜底（防「满屏 �」死循环） ----------

    /// 实测驱动：`_setmode(_O_U16TEXT)` + `wcout` + `L""` 必须被铲成窄字符 UTF-8 输出。
    #[test]
    fn sanitize_console_u16_converts_wide_output() {
        let code = concat!(
            "#include <windows.h>\n",
            "#include <io.h>\n",
            "#include <fcntl.h>\n",
            "#include <iostream>\n",
            "int main(){\n",
            "    _setmode(_fileno(stdout), _O_U16TEXT);\n",
            "    std::wcout << L\"欢迎来到猜数字游戏\" << std::endl;\n",
            "    std::wcin.get();\n",
            "    return 0;\n",
            "}\n",
        );
        let (out, n) = super::sanitize_console_u16(code);
        assert!(n >= 3, "n={n}, out={out}");
        assert!(!out.contains("_O_U16TEXT"), "{out}");
        assert!(!out.contains("wcout"), "{out}");
        assert!(!out.contains("L\""), "{out}");
        assert!(out.contains("std::cout << \"欢迎来到猜数字游戏\""), "{out}");
        assert!(
            out.contains("#include <windows.h>"),
            "头文件不能被误删：{out}"
        );
    }

    /// 混用 Win32 宽字符 API 的文件必须原样保留（删 L 会直接编译失败）。
    #[test]
    fn sanitize_console_u16_keeps_wide_api_code() {
        let code = concat!(
            "int main(){\n",
            "    _setmode(_fileno(stdout), _O_U16TEXT);\n",
            "    SetWindowTextW(hwnd, L\"标题\");\n",
            "    return 0;\n",
            "}\n",
        );
        let (out, n) = super::sanitize_console_u16(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    /// 没有 UTF-16 输出的干净代码必须零改动（幂等，避免把正常程序改坏）。
    #[test]
    fn sanitize_console_u16_untouched_clean_code() {
        let code = "#include <iostream>\nint main(){ std::cout << \"OK\" << std::endl; }\n";
        let (out, n) = super::sanitize_console_u16(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    // ---------- 并发写保护（revision / CAS）----------

    /// 端到端：读到 v1、磁盘已变 v2 时 write_code 必须整笔拒绝（STALE_WRITE），
    /// 磁盘保持 v2 原样；带正确 sha 时放行，并把这一笔记进 .wte/rev_log.jsonl。
    #[tokio::test]
    async fn write_code_rejects_stale_revision() {
        let dir = std::env::temp_dir().join(format!("wte_cas_e2e_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let v1 = "// v1\nint main() { return 0; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), v1).unwrap();
        let stale = crate::commands::revision::sha_of_file(&dir.join("src/main.cpp")).unwrap();

        // 另一个会话把手上的改动写进去了
        let v2 = "// v2 by other session\nint main() { return 2; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), v2).unwrap();

        let expect = Some(vec![crate::commands::revision::PathSha {
            path: "src/main.cpp".to_string(),
            sha: stale,
        }]);
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            "// v3 from me\nint main() { return 3; }\n".to_string(),
            None,
            None,
            None,
            expect,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "STALE_WRITE", "{}", err.message);
        // 盘上仍是别人的 v2，绝没被覆盖
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            v2
        );

        // 重读拿到最新 sha 后再写 → 放行，并留台账
        let fresh = crate::commands::revision::sha_of_file(&dir.join("src/main.cpp")).unwrap();
        let ok = super::write_code(
            dir.to_string_lossy().to_string(),
            "// v3 from me\nint main() { return 3; }\n".to_string(),
            None,
            None,
            None,
            Some(vec![crate::commands::revision::PathSha {
                path: "src/main.cpp".to_string(),
                sha: fresh,
            }]),
        )
        .await
        .unwrap();
        assert!(!ok.files[0].sha.is_empty(), "写入结果必须回传新 sha");
        assert!(std::fs::read_to_string(dir.join("src/main.cpp"))
            .unwrap()
            .contains("v3 from me"));
        let log = std::fs::read_to_string(dir.join(".wte/rev_log.jsonl")).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(last["path"], "src/main.cpp");
        assert_eq!(last["tool"], "write_file");
    }

    // ---------- Replit 式检查点快照 ----------

    /// 端到端：write_code 覆盖前自动快照 → rollback 后内容还原为快照前的版本，
    /// 且该轮及更新轮的快照目录被删除。
    #[tokio::test]
    async fn snapshot_then_rollback_restores_previous_content() {
        let dir = std::env::temp_dir().join(format!("wte_snap_e2e_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let original = "// round-0\nint main() { return 0; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), original).unwrap();

        // 第一轮重写：旧内容进 round-1 快照
        let r1 = super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-1\n#include <iostream>\nint main() { std::cout << 1; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(r1.entry_path.ends_with("main.cpp"));
        assert!(std::fs::read_to_string(dir.join("src/main.cpp"))
            .unwrap()
            .contains("round-1"));

        let snaps = super::list_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(snaps.len(), 1, "{snaps:?}");
        assert_eq!(snaps[0].round, 1);
        assert_eq!(snaps[0].files, vec!["src/main.cpp".to_string()]);
        assert!(snaps[0].ts_ms > 0, "meta.json 里应有时间戳");
        // 快照内容 = 覆盖前的原文件
        assert_eq!(
            std::fs::read_to_string(dir.join(".wte-snapshots/round-1/src/main.cpp")).unwrap(),
            original
        );

        // 第二轮重写：round-1 的内容进 round-2 快照
        super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-2\n#include <iostream>\nint main() { std::cout << 2; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            super::list_snapshots(dir.to_string_lossy().to_string())
                .await
                .unwrap()
                .len(),
            2
        );

        // 回滚到第 1 轮：文件还原为快照前的原内容
        let restored = super::rollback_snapshot(dir.to_string_lossy().to_string(), 1)
            .await
            .unwrap();
        assert_eq!(restored, vec!["src/main.cpp".to_string()]);
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            original
        );
        // 回滚后该轮及更新轮（round-1 / round-2）全部删除
        assert!(!dir.join(".wte-snapshots/round-1").exists());
        assert!(!dir.join(".wte-snapshots/round-2").exists());
        assert!(super::list_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap()
            .is_empty());

        // 清理全部快照：无快照时返回 false，目录也被移除
        std::fs::write(dir.join("src/main.cpp"), original).unwrap();
        super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-3\n#include <iostream>\nint main() { std::cout << 3; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(super::clear_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap());
        assert!(!dir.join(".wte-snapshots").exists());
        assert!(!super::clear_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 首次写入（目标文件不存在）不建空快照：round 从第一次真正覆盖才开始计数。
    #[tokio::test]
    async fn snapshot_skipped_when_no_existing_files() {
        let dir = std::env::temp_dir().join(format!("wte_snap_new_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        super::write_code(
            dir.to_string_lossy().to_string(),
            "#include <iostream>\nint main() { std::cout << \"first\"; return 0; }\n".to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            super::list_snapshots(dir.to_string_lossy().to_string())
                .await
                .unwrap()
                .is_empty(),
            "全新工程不应产生快照"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件树数据源：只列当前源码并跳过 .wte-snapshots；read_snapshot_file 能读回快照内容，
    /// 快照里不存在的文件返回 present=false。
    #[tokio::test]
    async fn list_project_files_skips_snapshots_and_reads_snapshot_file() {
        let dir = std::env::temp_dir().join(format!("wte_files_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".wte-snapshots/round-1/src")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), "// current").unwrap();
        std::fs::write(dir.join(".wte-snapshots/round-1/src/main.cpp"), "// old").unwrap();

        let root = dir.to_string_lossy().to_string();
        let files = super::list_project_files(root.clone()).await.unwrap();
        assert_eq!(files.len(), 1, "快照副本不能出现在文件树：{files:?}");
        assert_eq!(files[0].path, "src/main.cpp");
        // 实时预览靠 mtime 判断「文件有没有变」：真实文件必须带毫秒时间戳
        assert!(files[0].mtime_ms > 0, "真实文件应带 mtime：{files:?}");

        let snap = super::read_snapshot_file(root.clone(), 1, "src/main.cpp".to_string())
            .await
            .unwrap();
        assert!(snap.present);
        assert_eq!(snap.code, "// old");

        let missing = super::read_snapshot_file(root, 1, "src/new.cpp".to_string())
            .await
            .unwrap();
        assert!(!missing.present);
        assert_eq!(missing.code, "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 全局搜索：大小写不敏感、行号正确、跳过快照副本与噪声目录。
    #[tokio::test]
    async fn grep_project_finds_lines_and_skips_snapshots() {
        let dir = std::env::temp_dir().join(format!("wte_grep_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".wte-snapshots/round-1/src")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.cpp"), "int main() {\n  return Hello;\n}\n").unwrap();
        std::fs::write(dir.join(".wte-snapshots/round-1/src/a.cpp"), "Hello old\n").unwrap();

        let root = dir.to_string_lossy().to_string();
        let r = super::grep_project(root, "hello".to_string(), Some(10), None, None, None)
            .await
            .unwrap();
        assert_eq!(r.hits.len(), 1, "只应命中当前源码：{:?}", r.hits);
        assert_eq!(r.hits[0].path, "src/a.cpp");
        assert_eq!(r.hits[0].line, 2);
        assert!(r.hits[0].text.contains("Hello"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// collect_sources 绝不能扫 .wte-snapshots（快照里的旧 .cpp 一旦进编译就是重复定义）。
    #[test]
    fn collect_sources_skips_snapshot_dir() {
        let dir = std::env::temp_dir().join(format!("wte_snap_scan_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(
            dir.join("src")
                .join(".wte-snapshots")
                .join("round-1")
                .join("src"),
        )
        .unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), "int main() { return 0; }").unwrap();
        std::fs::write(
            dir.join("src")
                .join(".wte-snapshots")
                .join("round-1")
                .join("src")
                .join("main.cpp"),
            "int main() { return 1; }",
        )
        .unwrap();
        let found = crate::security::collect_sources(&dir);
        assert_eq!(found.len(), 1, "快照目录里的 .cpp 不能参与编译：{found:?}");
        assert!(found[0].ends_with("main.cpp"));
        assert!(
            !found[0].to_string_lossy().contains(".wte-snapshots"),
            "收集结果不能含快照路径：{found:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// prune：超过 5 轮自动删最旧，只保留最近 5 轮。
    #[test]
    fn snapshot_prune_keeps_latest_five_rounds() {
        let dir = std::env::temp_dir().join(format!("wte_snap_prune_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let mut expected_round = 1u32;
        for i in 0..7u32 {
            std::fs::write(dir.join("src/main.cpp"), format!("// v{i}")).unwrap();
            let round = super::snapshot_files(&dir, &["src/main.cpp".to_string()])
                .unwrap()
                .expect("已存在文件必须产生快照");
            assert_eq!(round, expected_round, "轮次应从 1 连续递增");
            expected_round += 1;
        }
        let rounds = super::existing_rounds(&dir);
        assert_eq!(rounds, vec![3, 4, 5, 6, 7], "只保留最近 5 轮：{rounds:?}");
        // 保留下来的最旧一轮（round-3）内容应是第 2 次写入前的 v2
        assert_eq!(
            std::fs::read_to_string(dir.join(".wte-snapshots/round-3/src/main.cpp")).unwrap(),
            "// v2"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RAE 测试专用临时目录（用进程号隔离，避免并行测试互踩）。
    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wte_rae_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---------- RAE 规范：create_rae_project ----------

    #[test]
    fn rae_template_normalization_and_invalid() {
        assert_eq!(super::normalize_rae_template("cpp").unwrap(), "cpp");
        assert_eq!(super::normalize_rae_template("C++").unwrap(), "cpp");
        assert_eq!(super::normalize_rae_template("python").unwrap(), "python");
        assert_eq!(super::normalize_rae_template("html").unwrap(), "html");
        assert_eq!(super::normalize_rae_template("blank").unwrap(), "blank");
        assert_eq!(super::normalize_rae_template("").unwrap(), "blank");
        assert_eq!(
            super::normalize_rae_template("ruby").unwrap_err().code,
            "RAE_TEMPLATE_INVALID"
        );
    }

    #[test]
    fn rae_placeholder_compiles_for_cpp_and_empty_for_blank() {
        let (entry, code) = super::placeholder_for_rae("cpp");
        assert_eq!(entry, "src/main.cpp");
        assert!(code.contains("int main"), "C++ 占位必须含 main");
        assert!(
            code.contains("#include <iostream>"),
            "C++ 占位必须含 iostream"
        );

        let (entry, code) = super::placeholder_for_rae("python");
        assert_eq!(entry, "src/main.py");
        assert!(code.contains("print("));

        let (entry, code) = super::placeholder_for_rae("blank");
        assert_eq!(entry, "");
        assert!(code.is_empty());
    }

    #[tokio::test]
    async fn rae_create_project_writes_skeleton_meta_and_placeholder() {
        let dir = tmp_dir("rae");
        let meta = super::create_rae_project(
            "贪吃蛇".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("应创建成功");

        assert!(!meta.project_id.is_empty(), "必须有唯一 projectId");
        assert_eq!(meta.name, "贪吃蛇");
        assert_eq!(meta.template, "cpp");
        assert_eq!(meta.version, "v0.1.0");
        assert_eq!(meta.entry_file, "src/main.cpp");
        assert!(meta.compile_ready, "cpp 模板必须写好占位");
        assert!(meta.initial_code.contains("int main"));
        assert!(
            meta.root.starts_with(&dir.to_string_lossy().to_string()),
            "root 应在基目录内"
        );

        // 骨架存在
        let project = std::path::PathBuf::from(&meta.root);
        assert!(project.join("src").is_dir(), "src/ 目录必须存在");
        assert!(project.join(".wte").is_dir(), ".wte/ 目录必须存在");
        assert!(project.join("src/main.cpp").is_file(), "入口占位必须存在");

        // meta.json 记录创建时间/类型/版本
        let raw = std::fs::read_to_string(project.join(".wte/meta.json")).unwrap();
        let m: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(m["projectId"], meta.project_id);
        assert_eq!(m["name"], "贪吃蛇");
        assert_eq!(m["title"], "贪吃蛇");
        assert!(
            m["dir"].as_str().unwrap().starts_with("proj_"),
            "物理目录名必须纯英文前缀"
        );
        assert_eq!(m["template"], "cpp");
        assert_eq!(m["version"], "v0.1.0");
        assert_eq!(m["entryFile"], "src/main.cpp");
        assert!(m["createdAt"].as_i64().unwrap() > 0, "必须记录创建时间");

        // history.json 空白（检查点起始）
        assert_eq!(
            std::fs::read_to_string(project.join(".wte/history.json")).unwrap(),
            "[]"
        );

        // 同名项目：物理目录改英文时间戳后，重复创建落在独立目录，绝不覆盖原项目
        let dup = super::create_rae_project(
            "贪吃蛇".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("同名项目应创建独立英文目录（不再因目录名撞名报错）");
        assert_ne!(dup.root, meta.root, "同名项目必须落在不同目录");
        assert_eq!(dup.title, "贪吃蛇", "title 保留原始中文项目名");
        assert!(dup.dir.starts_with("proj_"), "物理目录名必须纯英文前缀");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rae_create_project_blank_has_no_entry_and_path_traversal_blocked() {
        let dir = tmp_dir("rae-blank");
        // blank 模板：只建骨架，不写占位
        let meta = super::create_rae_project(
            "空项目".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("blank".to_string()),
        )
        .await
        .expect("blank 应创建成功");
        assert_eq!(meta.entry_file, "");
        assert!(!meta.compile_ready);
        assert!(meta.initial_code.is_empty());
        assert!(!std::path::PathBuf::from(&meta.root)
            .join("src/main.cpp")
            .exists());

        // 路径穿越：../evil 净化后必须落在基目录内（绝不越界）
        let evil = super::create_rae_project(
            "../evil".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("净化后仍是合法单段名，应能创建");
        let evil_path = std::path::PathBuf::from(&evil.root);
        let base = dunce::simplified(&dir);
        assert!(
            evil_path.starts_with(&base),
            "净化后的项目路径必须仍在基目录内，got {}",
            evil.root
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
