//! evolve/manifest.rs — 自进化补丁包 `patch.zip` 的 manifest 与完整性校验。
//!
//! 补丁包结构（固定）：
//! ```text
//! patch.zip
//! ├─ manifest.json          # 版本/会话/文件清单(sha256)/产物路径
//! ├─ diff/git.diff          # 源码差异（审计用）
//! ├─ diff/<相对路径>         # 变更的源码文件（新增/修改；删除项无实体）
//! ├─ bin/web-to-exe.exe     # 沙箱内重建的已签名 exe
//! └─ bin/web-to-exe.sig     # updater 私钥签名
//! ```
//!
//! 安全锚点：`bin/web-to-exe.sig` 必须对 exe 验签通过（复用 `gateway/integrity`），
//! manifest 中每个文件的 sha256 必须与实际字节一致。manifest 本身为本地生成、
//! 不含可执行载荷，故不单独签名——真正危险的载荷是 exe，由 `.sig` 兜底。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;

pub const PATCH_SCHEMA_VERSION: u32 = 1;
pub const MANIFEST_ENTRY: &str = "manifest.json";
pub const DIFF_ENTRY: &str = "diff/git.diff";
pub const EXE_ENTRY: &str = "bin/web-to-exe.exe";
pub const SIG_ENTRY: &str = "bin/web-to-exe.sig";

/// 单个变更文件清单项。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchFile {
    pub path: String,
    pub sha256: String,
    /// "add" | "mod" | "del"
    pub action: String,
}

/// patch.zip 顶层 manifest。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchManifest {
    pub schema_version: u32,
    pub from_version: String,
    pub to_version: String,
    pub session_id: String,
    pub created_at: u64,
    pub files: Vec<PatchFile>,
    pub artifact_exe: String,
    pub artifact_sig: String,
}

/// 字节的 SHA-256（小写 hex）。
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

/// 文件的 SHA-256（小写 hex）。分块流式读取，避免把大文件（安装包 / exe）整份读进内存。
pub fn sha256_file(path: &Path) -> Result<String, AppError> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)
        .map_err(|e| AppError::internal().with_detail(format!("读取文件计算哈希失败：{e}")))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| AppError::internal().with_detail(format!("读取文件计算哈希失败：{e}")))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}

/// 把 `git status` 的 XY 状态码归一为补丁动作。
pub fn action_of_status(status: &str) -> &'static str {
    match status.trim() {
        "A" | "??" => "add",
        "D" => "del",
        _ => "mod", // "M" / "R" 等一律按修改处理
    }
}

/// 写 patch.zip：manifest + diff + 变更文件 + 已签名 exe/sig。
///
/// `changed` 为 `(相对路径, 沙箱内绝对路径)`，只写「存在」的实体文件（删除项跳过）。
pub fn write_patch_zip(
    out_path: &Path,
    manifest: &PatchManifest,
    changed: &[(String, std::path::PathBuf)],
    diff_text: &str,
    exe_path: &Path,
    sig_path: &Path,
) -> Result<(), AppError> {
    use zip::write::SimpleFileOptions;
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let file = std::fs::File::create(out_path)
        .map_err(|e| AppError::internal().with_detail(format!("创建补丁包失败：{e}")))?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let mj = serde_json::to_string_pretty(manifest)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    zip.start_file(MANIFEST_ENTRY, opts)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    zip.write_all(mj.as_bytes())
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    zip.start_file(DIFF_ENTRY, opts)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    zip.write_all(diff_text.as_bytes())
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    for (rel, abs) in changed {
        let entry = format!("diff/{rel}");
        // 流式写入，避免把变更文件整份读进内存
        let mut f = std::fs::File::open(abs)
            .map_err(|e| AppError::internal().with_detail(format!("读取 {rel} 失败：{e}")))?;
        zip.start_file(entry, opts)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        std::io::copy(&mut f, &mut zip)
            .map_err(|e| AppError::internal().with_detail(format!("写入 {rel} 失败：{e}")))?;
    }

    // 补丁 exe 可能几十 MB：同样流式写入，避免整份驻留内存
    let mut exe_f = std::fs::File::open(exe_path)
        .map_err(|e| AppError::internal().with_detail(format!("读取补丁 exe 失败：{e}")))?;
    zip.start_file(EXE_ENTRY, opts)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::io::copy(&mut exe_f, &mut zip)
        .map_err(|e| AppError::internal().with_detail(format!("写入补丁 exe 失败：{e}")))?;

    let sig = std::fs::read(sig_path)
        .map_err(|e| AppError::internal().with_detail(format!("读取补丁 sig 失败：{e}")))?;
    zip.start_file(SIG_ENTRY, opts)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    zip.write_all(&sig)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    zip.finish()
        .map_err(|e| AppError::internal().with_detail(format!("补丁包封口失败：{e}")))?;
    Ok(())
}

/// 从 patch.zip 读 manifest。
pub fn read_manifest_from_zip(zip_path: &Path) -> Result<PatchManifest, AppError> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| AppError::new("EVOLVE_PATCH_OPEN", "无法打开补丁包").with_detail(e.to_string()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("EVOLVE_PATCH_BAD", "补丁包损坏").with_detail(e.to_string()))?;
    let mut mf = zip
        .by_name(MANIFEST_ENTRY)
        .map_err(|_| AppError::new("EVOLVE_PATCH_NO_MANIFEST", "补丁包缺少 manifest.json"))?;
    let mut buf = String::new();
    mf.read_to_string(&mut buf)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let m: PatchManifest = serde_json::from_str(&buf)
        .map_err(|e| AppError::new("EVOLVE_PATCH_BAD_MANIFEST", "manifest.json 解析失败").with_detail(e.to_string()))?;
    Ok(m)
}

/// 校验补丁包内每个变更文件的 sha256 与 manifest 一致（删除项无实体、跳过）。
pub fn verify_manifest_files(zip_path: &Path, m: &PatchManifest) -> Result<(), AppError> {
    let file = std::fs::File::open(zip_path)
        .map_err(|e| AppError::new("EVOLVE_PATCH_OPEN", "无法打开补丁包").with_detail(e.to_string()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("EVOLVE_PATCH_BAD", "补丁包损坏").with_detail(e.to_string()))?;
    for f in &m.files {
        if f.action == "del" {
            continue;
        }
        let entry = format!("diff/{}", f.path);
        let mut zf = zip
            .by_name(&entry)
            .map_err(|_| AppError::new("EVOLVE_PATCH_FILE_MISSING", format!("补丁包缺少 {entry}")))?;
        let mut bytes = Vec::new();
        zf.read_to_end(&mut bytes)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let got = sha256_hex(&bytes);
        if got != f.sha256 {
            return Err(AppError::new(
                "EVOLVE_PATCH_HASH_MISMATCH",
                format!("补丁文件 {entry} 哈希不匹配（清单 {}, 实际 {got}）", f.sha256),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("wte-evolve-manifest-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn sha256_is_stable_hex() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }

    #[test]
    fn action_of_status_maps_git_codes() {
        assert_eq!(action_of_status("A "), "add");
        assert_eq!(action_of_status("A"), "add");
        assert_eq!(action_of_status("??"), "add");
        assert_eq!(action_of_status(" M"), "mod");
        assert_eq!(action_of_status("M"), "mod");
        assert_eq!(action_of_status("R "), "mod");
        assert_eq!(action_of_status("D "), "del");
    }

    #[test]
    fn manifest_serialize_roundtrip() {
        let m = PatchManifest {
            schema_version: PATCH_SCHEMA_VERSION,
            from_version: "8.4.45".into(),
            to_version: "8.4.46".into(),
            session_id: "session-1".into(),
            created_at: 1700000000,
            files: vec![PatchFile {
                path: "app/src/main.rs".into(),
                sha256: "abc".into(),
                action: "mod".into(),
            }],
            artifact_exe: EXE_ENTRY.into(),
            artifact_sig: SIG_ENTRY.into(),
        };
        let raw = serde_json::to_string(&m).unwrap();
        let back: PatchManifest = serde_json::from_str(&raw).unwrap();
        assert_eq!(back, m);
    }

    #[test]
    fn patch_zip_write_read_verify_roundtrip() {
        let dir = tmp("zip");
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let file = src.join("main.rs");
        std::fs::write(&file, "fn main() {}\n").unwrap();
        let exe = dir.join("web-to-exe.exe");
        std::fs::write(&exe, b"EXE").unwrap();
        let sig = dir.join("web-to-exe.exe.sig");
        std::fs::write(&sig, b"SIG").unwrap();

        let file_hash = sha256_file(&file).unwrap();
        let m = PatchManifest {
            schema_version: PATCH_SCHEMA_VERSION,
            from_version: "8.4.45".into(),
            to_version: "8.4.46".into(),
            session_id: "session-1".into(),
            created_at: 1700000000,
            files: vec![PatchFile {
                path: "src/main.rs".into(),
                sha256: file_hash.clone(),
                action: "mod".into(),
            }],
            artifact_exe: EXE_ENTRY.into(),
            artifact_sig: SIG_ENTRY.into(),
        };

        let zip_path = dir.join("patch.zip");
        write_patch_zip(
            &zip_path,
            &m,
            &[("src/main.rs".into(), file.clone())],
            "diff text",
            &exe,
            &sig,
        )
        .unwrap();

        let read = read_manifest_from_zip(&zip_path).unwrap();
        assert_eq!(read, m);
        verify_manifest_files(&zip_path, &read).unwrap();

        // 篡改 diff 文件哈希 → 校验必须失败
        let mut bad = m.clone();
        bad.files[0].sha256 = "0".repeat(64);
        assert!(verify_manifest_files(&zip_path, &bad).is_err());

        std::fs::remove_dir_all(&dir).ok();
    }
}
