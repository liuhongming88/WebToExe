//! H5 套壳 APK 打包器（mobile_web 技能流水线）。
//!
//! 策略：不走 Gradle 全量编译，直接把「预置 WebView 壳模板 APK」里的
//! `assets/www/index.html` 替换为 AI 生成的页面，产出 dist/app.apk。
//! 壳模板随安装包内嵌（`resources/apk-template.apk`，12.5 KB），首次使用时释放到
//! %APPDATA%/WebToExeLhm/toolchains/android/apk-template.apk，用户侧不需要 Android SDK。
//! 改写 zip 会破坏模板原签名，因此打包后用内置调试密钥重签：有 SDK/Java 时
//! 通过 apksigner 完成并验证 v1+v2，无 SDK 时保留 v1（JAR）回退（见 apk_sign）。

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tauri::{AppHandle, Emitter};

use crate::builder::cpp17::BuildDone;
use crate::error::AppError;
use crate::toolchain::manager::app_data_root;

/// 壳模板相对 toolchains 目录的位置
const TEMPLATE_REL: &str = "android/apk-template.apk";
/// 安装包内置的 WebView 壳模板：编译期内嵌（约 12KB），用户侧无需 Android SDK
const TEMPLATE_BYTES: &[u8] = include_bytes!("../../resources/apk-template.apk");
/// 壳内被替换的页面路径（预置 WebView 壳约定）
const ASSET_INDEX: &str = "assets/www/index.html";
/// 产物文件名
const OUTPUT_NAME: &str = "app.apk";

fn chrono_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn log_line(app: &AppHandle, build_id: &str, stream: &str, msg: impl Into<String>) {
    let _ = app.emit(
        "build://log",
        serde_json::json!({
            "buildId": build_id, "stream": stream, "line": msg.into(), "ts": chrono_ms(),
        }),
    );
}

fn stage(app: &AppHandle, build_id: &str, name: &str, message: &str) {
    let _ = app.emit(
        "build://stage",
        serde_json::json!({
            "buildId": build_id, "stage": name, "message": message, "ts": chrono_ms(),
        }),
    );
}

/// 壳模板路径：%APPDATA%/WebToExeLhm/toolchains/android/apk-template.apk
pub fn template_path() -> PathBuf {
    app_data_root().join("toolchains").join(TEMPLATE_REL)
}

/// 确保壳模板就位：缺失或不可用时从安装包内嵌资源自愈释放，用户侧零 Android 环境。
pub fn ensure_template() -> Result<PathBuf, AppError> {
    let path = template_path();
    if path.is_file() && template_usable(&path) {
        return Ok(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| {
            AppError::new("COMPILE_FAILED", "创建安卓工具链目录失败").with_detail(e.to_string())
        })?;
    }
    std::fs::write(&path, TEMPLATE_BYTES).map_err(|e| {
        AppError::new("COMPILE_FAILED", "释放内置安卓壳模板失败").with_detail(e.to_string())
    })?;
    Ok(path)
}

/// 判断现有模板是否可用（能打开 zip 且含约定的页面）。旧版本残留的坏壳会被覆盖。
fn template_usable(path: &Path) -> bool {
    let Ok(f) = std::fs::File::open(path) else {
        return false;
    };
    let Ok(mut z) = zip::ZipArchive::new(f) else {
        return false;
    };
    let ok = z.by_name(ASSET_INDEX).is_ok();
    ok
}

/// 安卓打包环境是否可用：内置壳模板能释放且内含约定页面。
/// false 时前端把 H5 构建降级为 Windows 端 Web 桌面应用（不弹窗报错）。
pub fn android_env_ready() -> bool {
    match ensure_template() {
        Ok(p) => template_usable(&p),
        Err(_) => false,
    }
}

pub struct ApkBuilder;

impl ApkBuilder {
    pub async fn run(
        app: &AppHandle,
        build_id: &str,
        root: &Path,
        output_dir: &Path,
        cancel: Arc<AtomicBool>,
    ) -> Result<BuildDone, AppError> {
        let started = Instant::now();
        let out = output_dir.to_path_buf();

        stage(app, build_id, "validating", "检查 H5 页面与安卓壳模板");
        if cancel.load(Ordering::SeqCst) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        let index_html = root.join("src").join("index.html");
        if !index_html.is_file() {
            return Err(AppError::new(
                "COMPILE_FAILED",
                "未找到 src/index.html：请先在右侧网页让 AI 生成 H5 页面（```html 代码块）",
            ));
        }

        // 壳模板随安装包内嵌，缺失时自动释放——用户侧不需要任何 Android 环境
        let template = ensure_template()?;

        if cancel.load(Ordering::SeqCst) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        stage(
            app,
            build_id,
            "compiling",
            "替换壳内 index.html（zip 骨架打包）",
        );
        let html = tokio::fs::read(&index_html).await.map_err(|e| {
            AppError::new("COMPILE_FAILED", "读取 src/index.html 失败").with_detail(e.to_string())
        })?;
        if html.is_empty() {
            return Err(AppError::new("COMPILE_FAILED", "src/index.html 内容为空"));
        }

        tokio::fs::create_dir_all(&out).await.ok();
        let out_apk = out.join(OUTPUT_NAME);

        // zip 替换是 CPU/IO 密集小段操作，丢进 blocking 线程池，不占用 async 运行时
        let template_c = template.clone();
        let out_apk_c = out_apk.clone();
        let entry_count =
            tokio::task::spawn_blocking(move || replace_index_html(&template_c, &out_apk_c, &html))
                .await
                .map_err(|e| {
                    AppError::new("COMPILE_FAILED", "打包线程异常").with_detail(e.to_string())
                })??;

        log_line(
            app,
            build_id,
            "stdout",
            format!(
                "APK 骨架打包完成：{}（替换 {} 个壳内条目中的页面）",
                out_apk.display(),
                entry_count
            ),
        );

        // 改写 zip 会破坏模板原有签名，必须用内置调试密钥重新签名，否则手机装不上。
        stage(
            app,
            build_id,
            "signing",
            "调试签名 APK（优先 v1+v2，无 SDK 时回退 v1）",
        );
        let out_apk_s = out_apk.clone();
        let scheme =
            tokio::task::spawn_blocking(move || crate::builder::apk_sign::sign_apk(&out_apk_s))
                .await
                .map_err(|e| {
                    AppError::new("COMPILE_FAILED", "签名线程异常").with_detail(e.to_string())
                })??;
        log_line(
            app,
            build_id,
            "stdout",
            format!("APK 调试签名完成（{scheme}）：可用于安卓侧载测试"),
        );
        log_line(
            app,
            build_id,
            "stderr",
            "分发边界：内置调试证书与 targetSdk 29 仅用于测试；正式上架需使用自己的正式证书并升级 targetSdk",
        );

        stage(
            app,
            build_id,
            "done",
            "APK 已生成（调试签名，仅限侧载测试）",
        );

        Ok(BuildDone {
            build_id: build_id.to_string(),
            ok: true,
            output_path: Some(out_apk.to_string_lossy().to_string()),
            exit_code: Some(0),
            error: None,
            duration_ms: started.elapsed().as_millis() as u64,
            gui: false,
            terminal_reason: None,
            audit_dir: None,
            code: None,
        })
    }
}

/// 复制模板 APK 的全部条目，仅把 assets/www/index.html 换成生成的页面。
/// 返回复制的壳内条目数（用于日志）。
fn replace_index_html(template: &Path, out_apk: &Path, html: &[u8]) -> Result<usize, AppError> {
    let src = std::fs::File::open(template).map_err(|e| {
        AppError::new("COMPILE_FAILED", "打开壳模板失败").with_detail(e.to_string())
    })?;
    let mut zin = zip::ZipArchive::new(src).map_err(|e| {
        AppError::new("COMPILE_FAILED", "壳模板不是有效的 zip/APK 文件").with_detail(e.to_string())
    })?;
    let dst = std::fs::File::create(out_apk).map_err(|e| {
        AppError::new("COMPILE_FAILED", "创建 app.apk 失败").with_detail(e.to_string())
    })?;
    let mut zout = zip::ZipWriter::new(dst);

    let mut count = 0usize;
    let mut replaced = false;
    for i in 0..zin.len() {
        let mut entry = zin.by_index(i).map_err(|e| {
            AppError::new("COMPILE_FAILED", "读取壳模板条目失败").with_detail(e.to_string())
        })?;
        let name = entry.name().to_string();
        if name == ASSET_INDEX {
            replaced = true;
            continue; // 旧页面跳过，最后写入新页面
        }
        // 原样复制（保持压缩方式与元数据），避免重压缩破坏签名对齐之外的结构
        if entry.is_dir() {
            zout.add_directory(name, zip::write::SimpleFileOptions::default())
                .map_err(|e| {
                    AppError::new("COMPILE_FAILED", "写入 APK 目录条目失败")
                        .with_detail(e.to_string())
                })?;
        } else {
            let opts =
                zip::write::SimpleFileOptions::default().compression_method(entry.compression());
            zout.start_file(name, opts).map_err(|e| {
                AppError::new("COMPILE_FAILED", "写入 APK 条目失败").with_detail(e.to_string())
            })?;
            std::io::copy(&mut entry, &mut zout).map_err(|e| {
                AppError::new("COMPILE_FAILED", "复制 APK 条目失败").with_detail(e.to_string())
            })?;
        }
        count += 1;
    }

    if !replaced {
        return Err(AppError::new(
            "COMPILE_FAILED",
            format!(
                "壳模板中未找到 {}：请确认这是平台约定的 WebView 壳",
                ASSET_INDEX
            ),
        ));
    }

    zout.start_file(
        ASSET_INDEX,
        zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated),
    )
    .map_err(|e| {
        AppError::new("COMPILE_FAILED", "写入新 index.html 失败").with_detail(e.to_string())
    })?;
    zout.write_all(html).map_err(|e| {
        AppError::new("COMPILE_FAILED", "写入新 index.html 失败").with_detail(e.to_string())
    })?;
    zout.finish().map_err(|e| {
        AppError::new("COMPILE_FAILED", "完成 APK 写入失败").with_detail(e.to_string())
    })?;

    // 读回校验：确保新页面确实进包
    let check = std::fs::File::open(out_apk).map_err(|e| {
        AppError::new("COMPILE_FAILED", "回读 app.apk 失败").with_detail(e.to_string())
    })?;
    let mut zcheck = zip::ZipArchive::new(check).map_err(|e| {
        AppError::new("COMPILE_FAILED", "回读 app.apk 失败").with_detail(e.to_string())
    })?;
    let mut f = zcheck
        .by_name(ASSET_INDEX)
        .map_err(|_| AppError::new("COMPILE_FAILED", "打包校验失败：app.apk 内缺少 index.html"))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)
        .map_err(|e| AppError::new("COMPILE_FAILED", "打包校验失败").with_detail(e.to_string()))?;
    if buf != html {
        return Err(AppError::new(
            "COMPILE_FAILED",
            "打包校验失败：index.html 内容不一致",
        ));
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个最小合法壳模板：包含 assets/www/index.html 与另一个条目。
    fn make_template(dir: &Path) -> PathBuf {
        let tpl = dir.join("apk-template.apk");
        let f = std::fs::File::create(&tpl).expect("create template");
        let mut zw = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("assets/www/index.html", opts)
            .expect("start index");
        zw.write_all(b"<html>old</html>").expect("write index");
        zw.start_file("AndroidManifest.xml", opts)
            .expect("start manifest");
        zw.write_all(b"manifest-bytes").expect("write manifest");
        zw.finish().expect("finish template");
        tpl
    }

    #[test]
    fn replace_swaps_only_index_html() {
        let dir = std::env::temp_dir().join(format!("apk_tpl_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let tpl = make_template(&dir);
        let out = dir.join("app.apk");
        let html = b"<!DOCTYPE html><html>new</html>";
        let n = replace_index_html(&tpl, &out, html).expect("replace");
        assert_eq!(n, 1, "只复制 manifest 一个条目");

        let f = std::fs::File::open(&out).expect("open out");
        let mut za = zip::ZipArchive::new(f).expect("zip out");
        // 新页面已进包
        let mut s = String::new();
        za.by_name("assets/www/index.html")
            .expect("has index")
            .read_to_string(&mut s)
            .expect("read index");
        assert_eq!(s.as_bytes(), html);
        // 其他条目原样保留
        let mut m = String::new();
        za.by_name("AndroidManifest.xml")
            .expect("has manifest")
            .read_to_string(&mut m)
            .expect("read manifest");
        assert_eq!(m, "manifest-bytes");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_fails_when_template_lacks_index() {
        let dir = std::env::temp_dir().join(format!("apk_tpl_bad_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let tpl = dir.join("bad.apk");
        let f = std::fs::File::create(&tpl).expect("create bad");
        let mut zw = zip::ZipWriter::new(f);
        zw.start_file(
            "AndroidManifest.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .expect("start");
        zw.write_all(b"x").expect("write");
        zw.finish().expect("finish");

        let out = dir.join("out.apk");
        let err = replace_index_html(&tpl, &out, b"<html/>").expect_err("must fail");
        assert!(
            err.message.contains("assets/www/index.html"),
            "{}",
            err.message
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 用内置真实壳模板走一遍「替换页面 → 重签」，产物可被 apksigner verify 验证。
    #[test]
    fn builtin_template_packages_and_signs() {
        let dir = std::env::temp_dir().join("wte_apk_selftest");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");

        let tpl = dir.join("apk-template.apk");
        std::fs::write(&tpl, TEMPLATE_BYTES).expect("write template");
        let out = dir.join("app.apk");
        replace_index_html(&tpl, &out, b"<!DOCTYPE html><html><body>hi</body></html>")
            .expect("replace");

        crate::builder::apk_sign::sign_apk(&out).expect("sign");

        let f = std::fs::File::open(&out).expect("open signed");
        let mut z = zip::ZipArchive::new(f).expect("zip signed");
        for name in [
            "META-INF/MANIFEST.MF",
            "META-INF/CERT.SF",
            "META-INF/CERT.RSA",
        ] {
            assert!(z.by_name(name).is_ok(), "缺少签名条目 {}", name);
        }
        // 产物保留在临时目录，方便外部用 apksigner verify 复核
        println!("SIGNED_APK={}", out.display());
    }
}
