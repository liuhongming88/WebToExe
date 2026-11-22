//! 构建脚本：把 resources/ 复制到 OUT_DIR 并生成路径常量，供 manifest 加载。

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    tauri_build::build();

    // 复制内置 manifest 到 target 目录，编译期 include 使用绝对路径常量
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let src = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("resources")
        .join("toolchain-manifest.json");
    let dst = out_dir.join("toolchain-manifest.json");
    if src.exists() {
        fs::copy(&src, &dst).expect("failed to copy toolchain-manifest.json");
        println!("cargo:rerun-if-changed=resources/toolchain-manifest.json");
    }

    // 网页站点适配器同样在编译期内嵌，改动后需要重新编译
    println!("cargo:rerun-if-changed=resources/adapters.json");

    // 网页监工桥接脚本经 include_str! 内嵌（app.rs WEB_BRIDGE_SCRIPT），
    // 显式登记 rerun-if-changed，防止改动 web_ai_bridge.js 后 cargo 复用旧产物。
    println!("cargo:rerun-if-changed=scripts/web_ai_bridge.js");

    // 应用图标/资源在构建期由 tauri-build 内嵌（resource.rc -> resource.lib -> 链接进 exe）。
    // 必须显式登记 rerun-if-changed，否则图标改动后 cargo 会复用旧的 resource.lib，
    // 导致 exe 里仍是旧图标（实测：icon.ico 改圆角后未重跑 build.rs，产物仍为方形图标）。
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");

    // 测试 harness 也要带 comctl32 v6 清单：tauri 依赖会导入 TaskDialogIndirect，
    // 而 System32 的 comctl32 v5 不导出该符号。若测试 exe 没有 v6 清单，加载器会直接
    // STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139)，表现为 cargo test 一启动就崩，跟代码无关。
    // resource.lib 由 tauri-build 在 OUT_DIR 生成；lib.rs 里用 cfg(test) 的 #[link] 强制
    // 链进单元测试 harness（rustc-link-arg-tests 对 --lib 单测不生效，实测会被忽略）。
    println!("cargo:rustc-link-search=native={}", env::var("OUT_DIR").unwrap());
}
