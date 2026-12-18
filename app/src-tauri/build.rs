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

    // 开发专家技能包（dev-expert-pro，115 个文本文件）在编译期打成 zip 内嵌，
    // 首启由 dev_expert_skills::ensure_in 解压到 skills/dev-expert-pro/。
    // 单一来源：resources/dev-expert-pro/（与 agents/fusion-core 上游保持同步）。
    // 目录缺失时也要产出空 zip，避免 include_bytes! 编译失败。
    let dev_src = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("resources")
        .join("dev-expert-pro");
    let dev_zip = out_dir.join("dev-expert-pro.zip");
    if dev_src.is_dir() {
        let mut files = Vec::new();
        collect_files(&dev_src, &mut files);
        files.sort();
        for f in &files {
            println!("cargo:rerun-if-changed={}", f.display());
        }
    }
    zip_dir(&dev_src, &dev_zip);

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

    // ---- 构建指纹（V9.3.2）----
    // 让每个二进制自证「哪个提交、什么编译参数」，避免多会话并行/降配出包时无法核对。
    // 真实事故（12-17）：本机提交内存不足，被迫用 codegen-units=4 出包，产物无从自证。
    println!("cargo:rerun-if-changed=../.git/HEAD");
    let git = |args: &[&str]| -> Option<String> {
        let out = std::process::Command::new("git").args(args).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    };
    let sha = git(&["rev-parse", "--short=12", "HEAD"]).unwrap_or_else(|| "unknown".into());
    let dirty = std::process::Command::new("git")
        .args(["status", "--porcelain"])
        .output()
        .ok()
        .map(|o| {
            if o.status.success() && o.stdout.iter().all(|b| b.is_ascii_whitespace()) {
                "clean"
            } else {
                "dirty"
            }
        })
        .unwrap_or("unknown");
    let profile = env::var("PROFILE").unwrap_or_else(|_| "unknown".into());
    let cgu = env::var("CARGO_PROFILE_RELEASE_CODEGEN_UNITS").unwrap_or_else(|_| "manifest".into());
    let jobs = env::var("CARGO_BUILD_JOBS").unwrap_or_else(|_| "auto".into());
    let rustc_v = std::process::Command::new(env::var("RUSTC").unwrap_or_else(|_| "rustc".into()))
        .arg("-V")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_else(|| "unknown".into());
    let built_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    println!("cargo:rustc-env=WTE_BUILD_SHA={sha}");
    println!("cargo:rustc-env=WTE_BUILD_DIRTY={dirty}");
    println!("cargo:rustc-env=WTE_BUILD_PROFILE={profile}");
    println!("cargo:rustc-env=WTE_BUILD_CGU={cgu}");
    println!("cargo:rustc-env=WTE_BUILD_JOBS={jobs}");
    println!("cargo:rustc-env=WTE_BUILD_RUSTC={rustc_v}");
    println!("cargo:rustc-env=WTE_BUILD_AT={built_at}");
}

/// 递归收集目录下全部文件（不跟随符号链接，避免打包越界）。
fn collect_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for ent in rd.flatten() {
        let path = ent.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else {
            out.push(path);
        }
    }
}

/// 把目录打成 zip（相对路径用 `/` 分隔，条目顺序固定，便于复现）。
fn zip_dir(src: &std::path::Path, dst: &PathBuf) {
    use std::io::Write;
    let file = fs::File::create(dst).expect("failed to create dev-expert-pro.zip");
    let mut zip = zip::ZipWriter::new(file);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut files = Vec::new();
    if src.is_dir() {
        collect_files(src, &mut files);
    }
    files.sort();
    for path in files {
        let rel = path
            .strip_prefix(src)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        zip.start_file(rel, opts).expect("failed to add zip entry");
        let bytes = fs::read(&path).expect("failed to read skill file");
        zip.write_all(&bytes).expect("failed to write zip entry");
    }
    zip.finish().expect("failed to finish dev-expert-pro.zip");
}
