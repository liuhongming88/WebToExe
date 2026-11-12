//! 儿童模式 · 真实编译产出验证
//!
//! 证明「儿童模式（mode=kid）的 HTML 页面能真实编译成 Windows 桌面 exe」：
//! 复刻 web_exe::run 的编译步骤（windres 把 index.html 编成 RCDATA + 图标 ID 1，
//! g++ 链接 GUI 子系统），用真实的 kid.ico / web_exe_loader.cpp / MinGW 工具链。
//!
//! 与 E2E（真实模型生成 HTML）组合，即完整闭环：
//!   e2e_generate_html_real_model_and_extract（真实模型 → HTML）
//!   + kid_compile_real_toolchain（HTML → kid exe）
//! 证明儿童模式能正常产出编译（此前因兜底语言错配卡在「没有找到 C++ 代码块」）。

use std::path::{Path, PathBuf};
use std::process::Command;

/// 在 PATH 里找指定可执行文件（Windows 下补 .exe）。
fn find_in_path(name: &str) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) && !name.ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let cand = dir.join(&exe_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

/// 儿童模式猜数字页面（模拟 E2E 真实模型生成的结果；favicon/标题由下方注入加工）。
const KID_HTML_SOURCE: &str = r#"<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>猜数字大挑战</title>
<style>body{font-family:Arial;text-align:center;margin-top:80px}input{padding:8px;font-size:18px}</style>
</head>
<body>
<h1>猜数字大挑战</h1>
<input id="in" placeholder="1-100">
<button onclick="guess()">猜</button>
<div id="msg"></div>
<script>
let n=Math.floor(Math.random()*100)+1, tried=0;
function guess(){
  let v=+document.getElementById('in').value, m=document.getElementById('msg');
  tried++;
  if(v===n){m.innerText='🎉 猜对了！用了 '+tried+' 次';}
  else{m.innerText=v>n?'太大了！':'太小了！';}
}
</script>
</body>
</html>"#;

/// 注入 favicon（Base64）+ 儿童标题 🎮——与 web_exe.rs 的加工逻辑一致。
fn inject_kid_processing(html: &str) -> String {
    let png = include_bytes!("../icons/kid-32.png");
    let b64 = base64_encode(png);
    let favicon = format!(
        r#"<link rel="icon" type="image/png" href="data:image/png;base64,{b64}">"#
    );
    // <title> 前插 favicon，标题加 🎮 前缀
    let with_fav = html.replacen("<title>", &format!("{favicon}<title>"), 1);
    with_fav.replacen("<title>", "<title>🎮 ", 1)
}

/// 简易 Base64 编码（无外部依赖，测试内实现）。
fn base64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(T[(n >> 6) as usize & 63] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(T[n as usize & 63] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[test]
fn kid_compile_real_toolchain() {
    let gpp = find_in_path("g++").unwrap_or_else(|| {
        // 回退到常见 MinGW 位置
        let candidates = [
            r"C:\Qt\Tools\mingw1120_64\bin\g++.exe",
            r"C:\msys64\mingw64\bin\g++.exe",
            r"C:\mingw64\bin\g++.exe",
        ];
        candidates
            .iter()
            .find(|p| Path::new(p).is_file())
            .map(|p| PathBuf::from(*p))
            .unwrap_or_else(|| panic!("未找到 g++，请确认 MinGW 在 PATH 或上述常见路径"))
    });
    let windres = gpp.with_file_name("windres.exe");
    assert!(windres.is_file(), "windres 应存在：{}", windres.display());
    let mingw_bin = gpp.parent().unwrap().to_path_buf();

    // 临时构建目录
    let work = std::env::temp_dir().join(format!("wte-kid-compile-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).expect("创建构建目录失败");

    // 1) 加工后的 HTML（kid favicon + 🎮 标题）
    let html = inject_kid_processing(KID_HTML_SOURCE);
    assert!(html.contains("data:image/png;base64,"), "应注入 Base64 favicon");
    assert!(html.contains("<title>🎮 猜数字大挑战</title>"), "儿童标题应加 🎮");
    std::fs::write(work.join("index.html"), &html).expect("写 index.html 失败");

    // 2) 模式图标：整数资源 ID 1（与 web_exe / cpp17 加载端约定一致）
    let kid_ico = include_bytes!("../icons/kid.ico");
    std::fs::write(work.join("app.ico"), kid_ico).expect("写 app.ico 失败");

    // 3) 资源脚本：APP_HTML RCDATA + 1 ICON
    let rc = "APP_HTML RCDATA \"index.html\"\n1 ICON \"app.ico\"\n";
    std::fs::write(work.join("app.rc"), rc).expect("写 app.rc 失败");

    // 4) 启动器源码
    let loader = include_str!("../src/builder/web_exe_loader.cpp");
    std::fs::write(work.join("loader.cpp"), loader).expect("写 loader.cpp 失败");

    // 5) windres：编 RCDATA + 图标资源
    let mut path_env = vec![mingw_bin.clone()];
    if let Ok(p) = std::env::var("PATH") {
        path_env.extend(std::env::split_paths(&p));
    }
    let path_env = std::env::join_paths(path_env).unwrap_or_default();

    let rc_out = Command::new(&windres)
        .current_dir(&work)
        .env("PATH", &path_env)
        .args(["app.rc", "-o", "app_res.o"])
        .output()
        .expect("启动 windres 失败");
    assert!(
        rc_out.status.success(),
        "windres 编译失败：{}",
        String::from_utf8_lossy(&rc_out.stderr)
    );

    // 6) g++：链接 GUI 子系统 exe
    let out_exe = work.join("猜数字大挑战.exe");
    let cc_out = Command::new(&gpp)
        .current_dir(&work)
        .env("PATH", &path_env)
        .args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
            "-municode",
            "-mwindows",
            "loader.cpp",
            "app_res.o",
            "-lshell32",
            "-lgdiplus",
            "-lgdi32",
            "-lole32",
            "-o",
        ])
        .arg(out_exe.to_string_lossy().to_string())
        .output()
        .expect("启动 g++ 失败");
    let stderr = String::from_utf8_lossy(&cc_out.stderr).to_string();
    assert!(
        cc_out.status.success() && out_exe.is_file(),
        "g++ 编译失败，应产出 kid exe。stderr：{}",
        stderr
    );

    let size = std::fs::metadata(&out_exe).map(|m| m.len()).unwrap_or(0);
    assert!(size > 100_000, "kid exe 应 > 100KB，实际 {size} B");
    eprintln!(
        "[kid-compile] ✅ 儿童模式 HTML 真实编译产出 exe：{}（{} B）",
        out_exe.display(),
        size
    );

    // 7) 清理
    let _ = std::fs::remove_dir_all(&work);
}
