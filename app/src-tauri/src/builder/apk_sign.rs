//! APK 调试签名：优先 apksigner v1+v2，无 SDK/Java 时回退内置 v1（JAR）。
//!
//! 壳模板被改写后，原有的 v2/v3 签名必然失效，手机端会拒绝安装
//! （INSTALL_PARSE_FAILED_NO_CERTIFICATES）。增强分支调用用户已有 apksigner 并验签；
//! 零依赖分支重新生成 META-INF/MANIFEST.MF + CERT.SF + CERT.RSA。
//!
//! 说明：壳模板 targetSdk 固定为 29，v1 仅用于调试侧载；内置密钥公开随包分发，
//! 不能作为正式发布身份，正式上架还需用户正式证书与符合商店要求的 targetSdk。

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey};
use rsa::signature::{SignatureEncoding, Signer};
use rsa::RsaPrivateKey;
use sha2::{Digest, Sha256};

use crate::error::AppError;

/// 内置调试签名密钥（与壳模板同一身份）。私钥随程序分发，仅用于调试侧载场景。
const KEY_PEM: &str = include_str!("../../resources/apk-signing-key.pem");
const CERT_DER: &[u8] = include_bytes!("../../resources/apk-signing-cert.der");

const MANIFEST_NAME: &str = "META-INF/MANIFEST.MF";
const SF_NAME: &str = "META-INF/CERT.SF";
const RSA_NAME: &str = "META-INF/CERT.RSA";

/// 优先使用 Android SDK 的 apksigner 完成 v1+v2；无 SDK/Java 时保留零依赖 v1 回退。
pub fn sign_apk(path: &Path) -> Result<&'static str, AppError> {
    let apksigner = detect_apksigner();
    sign_apk_with(path, apksigner.as_deref())
}

fn sign_apk_with(path: &Path, apksigner: Option<&Path>) -> Result<&'static str, AppError> {
    match apksigner {
        Some(tool) => {
            sign_apk_v1v2(path, tool)?;
            Ok("v1+v2")
        }
        None => {
            sign_apk_v1(path)?;
            Ok("v1")
        }
    }
}

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|path| path.is_file())
}

fn java_available() -> bool {
    std::env::var_os("JAVA_HOME")
        .map(PathBuf::from)
        .map(|home| home.join("bin").join("java.exe").is_file())
        .unwrap_or(false)
        || find_on_path(&["java.exe", "java"]).is_some()
}

/// 只发现已有工具，不下载 SDK；build-tools 按数值版本选择最新可用项。
fn detect_apksigner() -> Option<PathBuf> {
    if !java_available() {
        return None;
    }
    for key in ["WTE_APKSIGNER", "APKSIGNER"] {
        if let Some(path) = std::env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_file())
        {
            return Some(path);
        }
    }
    for key in ["ANDROID_SDK_ROOT", "ANDROID_HOME"] {
        let Some(root) = std::env::var_os(key) else {
            continue;
        };
        let build_tools = PathBuf::from(root).join("build-tools");
        let Ok(entries) = std::fs::read_dir(build_tools) else {
            continue;
        };
        let mut versions: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.join("apksigner.bat").is_file())
            .collect();
        versions.sort_by_key(|path| {
            path.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .split(|c: char| !c.is_ascii_digit())
                .filter(|part| !part.is_empty())
                .map(|part| part.parse::<u32>().unwrap_or(0))
                .collect::<Vec<_>>()
        });
        if let Some(path) = versions.pop() {
            return Some(path.join("apksigner.bat"));
        }
    }
    find_on_path(&["apksigner.bat", "apksigner.cmd", "apksigner"])
}

fn apksigner_cmd(tool: &Path) -> Command {
    let batch = tool
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
        .unwrap_or(false);
    let mut cmd = if batch {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/D", "/S", "/C"]).arg(tool);
        cmd
    } else {
        Command::new(tool)
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn signer_output(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

/// 有界管道读取：线程持续排空输出，主线程只等有界时间，避免孙进程持有句柄卡死。
struct ApkPipe {
    bytes: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Receiver<()>,
}

impl ApkPipe {
    fn spawn<R: Read + Send + 'static>(mut reader: R) -> Self {
        let bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let writer = std::sync::Arc::clone(&bytes);
        let (tx, done) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => writer
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .extend_from_slice(&buf[..n]),
                }
            }
            let _ = tx.send(());
        });
        Self { bytes, done }
    }

    fn finish(self, timeout: std::time::Duration) -> Vec<u8> {
        let _ = self.done.recv_timeout(timeout);
        self.bytes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// 精确终止当前 apksigner 进程树；禁止按 java/cmd 名称误杀其他进程。
fn kill_apksigner_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run_apksigner(
    cmd: &mut Command,
    timeout: std::time::Duration,
    operation: &'static str,
) -> Result<Output, AppError> {
    let fail = |msg: &str, detail: String| {
        AppError::new("APK_SIGNER_FAILED", msg).with_detail(detail)
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| fail("无法启动 apksigner", e.to_string()))?;
    let stdout = child.stdout.take().map(ApkPipe::spawn);
    let stderr = child.stderr.take().map(ApkPipe::spawn);
    let deadline = std::time::Instant::now() + timeout;

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() >= deadline => {
                kill_apksigner_tree(&mut child);
                let out = stdout
                    .map(|p| p.finish(std::time::Duration::from_millis(200)))
                    .unwrap_or_default();
                let err = stderr
                    .map(|p| p.finish(std::time::Duration::from_millis(200)))
                    .unwrap_or_default();
                let detail = format!(
                    "超过 {} 秒，已终止进程树\n{}{}",
                    timeout.as_secs_f64(),
                    String::from_utf8_lossy(&out),
                    String::from_utf8_lossy(&err)
                );
                return Err(fail(&format!("apksigner {operation}超时"), detail));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(e) => {
                kill_apksigner_tree(&mut child);
                return Err(fail("等待 apksigner 失败", e.to_string()));
            }
        }
    };

    Ok(Output {
        status,
        stdout: stdout
            .map(|p| p.finish(std::time::Duration::from_secs(1)))
            .unwrap_or_default(),
        stderr: stderr
            .map(|p| p.finish(std::time::Duration::from_secs(1)))
            .unwrap_or_default(),
    })
}

fn sign_apk_v1v2(path: &Path, tool: &Path) -> Result<(), AppError> {
    sign_apk_v1v2_with_timeout(
        path,
        tool,
        std::time::Duration::from_secs(120),
        std::time::Duration::from_secs(30),
    )
}

fn sign_apk_v1v2_with_timeout(
    path: &Path,
    tool: &Path,
    sign_timeout: std::time::Duration,
    verify_timeout: std::time::Duration,
) -> Result<(), AppError> {
    let fail =
        |msg: &str, detail: String| AppError::new("APK_SIGNER_FAILED", msg).with_detail(detail);
    let dir = path
        .parent()
        .ok_or_else(|| AppError::new("APK_SIGNER_FAILED", "APK 输出路径无效"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let key = dir.join(format!(".wte-apk-{id}.key.pk8"));
    let cert = dir.join(format!(".wte-apk-{id}.cert.der"));
    let signed = dir.join(format!(".wte-apk-{id}.signed.apk"));

    let result = (|| -> Result<(), AppError> {
        // apksigner 的 --key 只接受未加密 PKCS#8 DER，不接受 PEM 文本。
        let key_der = RsaPrivateKey::from_pkcs8_pem(KEY_PEM)
            .map_err(|e| fail("解析内置签名密钥失败", e.to_string()))?
            .to_pkcs8_der()
            .map_err(|e| fail("转换 PKCS#8 DER 密钥失败", e.to_string()))?;
        std::fs::write(&key, key_der.as_bytes())
            .map_err(|e| fail("写入临时签名密钥失败", e.to_string()))?;
        std::fs::write(&cert, CERT_DER).map_err(|e| fail("写入临时签名证书失败", e.to_string()))?;
        let output = run_apksigner(
            apksigner_cmd(tool)
                .arg("sign")
                .arg("--key")
                .arg(&key)
                .arg("--cert")
                .arg(&cert)
                .args(["--v1-signer-name", "CERT"])
                .args(["--v1-signing-enabled", "true"])
                .args(["--v2-signing-enabled", "true"])
                .args(["--v3-signing-enabled", "false"])
                .args(["--v4-signing-enabled", "false"])
                .arg("--in")
                .arg(path)
                .arg("--out")
                .arg(&signed),
            sign_timeout,
            "签名",
        )?;
        if !output.status.success() {
            return Err(fail("apksigner 签名失败", signer_output(&output)));
        }

        let verified = run_apksigner(
            apksigner_cmd(tool)
                .arg("verify")
                .arg("--verbose")
                .arg("--print-certs")
                .arg(&signed),
            verify_timeout,
            "验签",
        )?;
        let text = signer_output(&verified).to_ascii_lowercase();
        let scheme_ok = |scheme: &str| {
            text.lines().any(|line| {
                line.contains(&format!("verified using {scheme} scheme")) && line.contains(": true")
            })
        };
        if !verified.status.success() || !scheme_ok("v1") || !scheme_ok("v2") {
            return Err(fail("apksigner 未确认 v1+v2 验签通过", text));
        }
        std::fs::rename(&signed, path)
            .map_err(|e| fail("替换 v1+v2 签名 APK 失败", e.to_string()))?;
        Ok(())
    })();

    for temp in [&key, &cert, &signed] {
        std::fs::remove_file(temp).ok();
    }
    result
}

/// 无 SDK 回退：丢弃模板旧签名条目，重新计算摘要并写入新签名。
fn sign_apk_v1(path: &Path) -> Result<(), AppError> {
    let fail = |msg: &str, e: String| AppError::new("COMPILE_FAILED", msg).with_detail(e);

    // 1. 读出除 META-INF 之外的全部条目
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    {
        let f =
            std::fs::File::open(path).map_err(|e| fail("读取待签名 APK 失败", e.to_string()))?;
        let mut zin =
            zip::ZipArchive::new(f).map_err(|e| fail("APK 不是有效的 zip", e.to_string()))?;
        for i in 0..zin.len() {
            let mut entry = zin
                .by_index(i)
                .map_err(|e| fail("读取 APK 条目失败", e.to_string()))?;
            let name = entry.name().to_string();
            // 模板自带的旧签名必须丢弃，否则会与新摘要冲突
            if name.starts_with("META-INF/") {
                continue;
            }
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| fail("读取 APK 条目内容失败", e.to_string()))?;
            entries.push((name, buf));
        }
    }

    // 2. MANIFEST.MF：每个条目一份 SHA-256 摘要
    let mut manifest = Vec::new();
    let mut sections: Vec<(String, Vec<u8>)> = Vec::with_capacity(entries.len());
    manifest.extend_from_slice(b"Manifest-Version: 1.0\r\nCreated-By: WebToExeLhm\r\n\r\n");
    for (name, data) in &entries {
        let digest = Sha256::digest(data);
        let mut sec = Vec::new();
        sec.extend_from_slice(format!("Name: {}\r\n", name).as_bytes());
        sec.extend_from_slice(
            format!("SHA-256-Digest: {}\r\n\r\n", STANDARD.encode(digest)).as_bytes(),
        );
        manifest.extend_from_slice(&sec);
        sections.push((name.clone(), sec));
    }

    // 3. CERT.SF：清单整体摘要 + 每个条目的摘要段。
    // Android 的 v1 校验按「.SF 中的条目段」决定哪些条目被覆盖，
    // 只写整体摘要会被判为 "entry not signed"。
    let mut sf = Vec::new();
    sf.extend_from_slice(b"Signature-Version: 1.0\r\nCreated-By: WebToExeLhm\r\n");
    sf.extend_from_slice(
        format!(
            "SHA-256-Digest-Manifest: {}\r\n\r\n",
            STANDARD.encode(Sha256::digest(&manifest))
        )
        .as_bytes(),
    );
    for (name, sec) in &sections {
        sf.extend_from_slice(format!("Name: {}\r\n", name).as_bytes());
        sf.extend_from_slice(
            format!(
                "SHA-256-Digest: {}\r\n\r\n",
                STANDARD.encode(Sha256::digest(sec))
            )
            .as_bytes(),
        );
    }
    let sf_bytes = sf;

    // 4. CERT.RSA：对 CERT.SF 的 PKCS#7 分离签名
    let key = RsaPrivateKey::from_pkcs8_pem(KEY_PEM)
        .map_err(|e| fail("解析内置签名密钥失败", e.to_string()))?;
    let signing_key = SigningKey::<Sha256>::new(key);
    let signature = signing_key.sign(&sf_bytes).to_vec();
    let cert_rsa = build_pkcs7(&signature)?;

    // 5. 重写 zip：MANIFEST.MF 必须位于首项，否则 JarInputStream 会把它当普通条目，
    // 导致 jarsigner/Android 不同读取路径对签名覆盖范围得出不一致结果。
    let tmp = path.with_extension("apk.tmp");
    {
        let f =
            std::fs::File::create(&tmp).map_err(|e| fail("创建临时 APK 失败", e.to_string()))?;
        let mut zout = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);

        for (name, data) in [
            (MANIFEST_NAME, manifest.as_slice()),
            (SF_NAME, sf_bytes.as_slice()),
            (RSA_NAME, cert_rsa.as_slice()),
        ] {
            zout.start_file(name, opts)
                .map_err(|e| fail("写入签名条目失败", e.to_string()))?;
            zout.write_all(data)
                .map_err(|e| fail("写入签名条目内容失败", e.to_string()))?;
        }
        for (name, data) in &entries {
            if name.ends_with('/') {
                zout.add_directory(name.clone(), opts)
                    .map_err(|e| fail("写入目录条目失败", e.to_string()))?;
                continue;
            }
            zout.start_file(name.clone(), opts)
                .map_err(|e| fail("写入 APK 条目失败", e.to_string()))?;
            zout.write_all(data)
                .map_err(|e| fail("写入 APK 条目内容失败", e.to_string()))?;
        }
        zout.finish()
            .map_err(|e| fail("完成签名 APK 写入失败", e.to_string()))?;
    }
    std::fs::rename(&tmp, path).map_err(|e| fail("替换签名后的 APK 失败", e.to_string()))?;
    Ok(())
}

// ---------- PKCS#7（DER） ----------

fn build_pkcs7(signature: &[u8]) -> Result<Vec<u8>, AppError> {
    let (issuer, serial) = issuer_and_serial(CERT_DER).ok_or_else(|| {
        AppError::new("COMPILE_FAILED", "内置证书解析失败：无法读取 issuer/serial")
    })?;

    let alg_sha256 = seq(vec![OID_SHA256.to_vec(), NULL.to_vec()]);
    // 签名算法必须是 sha256WithRSAEncryption（JAR 规范/jarsigner 约定），
    // 用 rsaEncryption 会让 Android 侧无法映射到具体校验算法。
    let alg_sha256_rsa = seq(vec![OID_SHA256_RSA.to_vec(), NULL.to_vec()]);

    // SignerInfo
    let signer_info = seq(vec![
        INT_ONE.to_vec(),
        seq(vec![issuer, serial]),
        alg_sha256.clone(),
        alg_sha256_rsa,
        der_tlv(0x04, signature), // OCTET STRING
    ]);

    // SignedData（detached：contentInfo 只有 data OID）
    let signed_data = seq(vec![
        INT_ONE.to_vec(),
        der_tlv(0x31, &alg_sha256),   // digestAlgorithms SET
        seq(vec![OID_DATA.to_vec()]), // contentType = data
        der_tlv(0xA0, CERT_DER),      // certificates [0] IMPLICIT
        der_tlv(0x31, &signer_info),  // signerInfos SET
    ]);

    Ok(seq(vec![
        OID_SIGNED_DATA.to_vec(),
        der_tlv(0xA0, &signed_data), // [0] EXPLICIT
    ]))
}

const NULL: [u8; 2] = [0x05, 0x00];
const INT_ONE: [u8; 3] = [0x02, 0x01, 0x01];

/// OID 1.2.840.113549.1.7.2（signedData）
const OID_SIGNED_DATA: [u8; 11] = [
    0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07, 0x02,
];
/// OID 1.2.840.113549.1.7.1（data）
const OID_DATA: [u8; 11] = [
    0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07, 0x01,
];
/// OID 2.16.840.1.101.3.4.2.1（SHA-256）
const OID_SHA256: [u8; 11] = [
    0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
];
/// OID 1.2.840.113549.1.1.11（sha256WithRSAEncryption）
const OID_SHA256_RSA: [u8; 11] = [
    0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x0B,
];

fn der_len(n: usize) -> Vec<u8> {
    if n < 0x80 {
        vec![n as u8]
    } else if n < 0x100 {
        vec![0x81, n as u8]
    } else if n < 0x10000 {
        vec![0x82, (n >> 8) as u8, (n & 0xFF) as u8]
    } else {
        vec![
            0x83,
            (n >> 16) as u8,
            ((n >> 8) & 0xFF) as u8,
            (n & 0xFF) as u8,
        ]
    }
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(content.len() + 4);
    out.push(tag);
    out.extend_from_slice(&der_len(content.len()));
    out.extend_from_slice(content);
    out
}

fn seq(items: Vec<Vec<u8>>) -> Vec<u8> {
    let mut body = Vec::new();
    for it in items {
        body.extend_from_slice(&it);
    }
    der_tlv(0x30, &body)
}

/// 读取 TLV：返回 (tag, content 起始偏移, content 长度, 整个 TLV 长度)
fn tlv(data: &[u8], pos: usize) -> Option<(u8, usize, usize, usize)> {
    let tag = *data.get(pos)?;
    let first = *data.get(pos + 1)? as usize;
    let (len, hdr) = if first & 0x80 == 0 {
        (first, 2)
    } else {
        let n = first & 0x7F;
        let mut v = 0usize;
        for i in 0..n {
            v = (v << 8) | *data.get(pos + 2 + i)? as usize;
        }
        (v, 2 + n)
    };
    Some((tag, pos + hdr, len, hdr + len))
}

/// 从 X.509 证书中取出 issuer Name 与 serialNumber 的完整 DER 片段。
fn issuer_and_serial(cert: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    // Certificate ::= SEQUENCE { tbsCertificate SEQUENCE, ... }
    let (tag, cs, _, _) = tlv(cert, 0)?;
    if tag != 0x30 {
        return None;
    }
    let (tbs_tag, mut p, _, _) = tlv(cert, cs)?;
    if tbs_tag != 0x30 {
        return None;
    }

    // 可选的 [0] version
    let (tag, _, _, total) = tlv(cert, p)?;
    if tag == 0xA0 {
        p += total;
    }
    // serialNumber INTEGER
    let (tag, _, _, total) = tlv(cert, p)?;
    if tag != 0x02 {
        return None;
    }
    let serial = cert[p..p + total].to_vec();
    p += total;
    // signature AlgorithmIdentifier
    let (_, _, _, total) = tlv(cert, p)?;
    p += total;
    // issuer Name
    let (_, _, _, total) = tlv(cert, p)?;
    let issuer = cert[p..p + total].to_vec();
    Some((issuer, serial))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_v1_fallback_reports_scheme() {
        let dir = std::env::temp_dir().join(format!("apk_v1_fallback_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("fallback.apk");
        let file = std::fs::File::create(&path).expect("create apk");
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file(
            "assets/www/index.html",
            zip::write::SimpleFileOptions::default(),
        )
        .expect("start entry");
        zip.write_all(b"<html>offline</html>").expect("write entry");
        zip.finish().expect("finish apk");

        let scheme = sign_apk_with(&path, None).expect("无 SDK 时回退 v1");
        assert_eq!(scheme, "v1");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn apksigner_branch_requires_v1_and_v2_verification() {
        let dir = std::env::temp_dir().join(format!("apk_v2_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("enhanced.apk");
        let file = std::fs::File::create(&path).expect("create apk");
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file(
            "assets/www/index.html",
            zip::write::SimpleFileOptions::default(),
        )
        .expect("start entry");
        zip.write_all(b"<html>enhanced</html>")
            .expect("write entry");
        zip.finish().expect("finish apk");

        let tool = dir.join("apksigner.cmd");
        std::fs::write(
            &tool,
            r#"@echo off
if "%~1"=="verify" (
  echo Verified using v1 scheme (JAR signing^): true
  echo Verified using v2 scheme (APK Signature Scheme v2^): true
  exit /b 0
)
echo %*> "%~dp0args.txt"
set "input="
set "output="
:parse
if "%~1"=="" goto sign
if "%~1"=="--in" set "input=%~2"
if "%~1"=="--out" set "output=%~2"
shift
goto parse
:sign
copy /y "%input%" "%output%" >nul
"#,
        )
        .expect("write fake apksigner");

        let scheme = sign_apk_with(&path, Some(&tool)).expect("apksigner v1+v2");
        assert_eq!(scheme, "v1+v2");
        let args = std::fs::read_to_string(dir.join("args.txt")).expect("read signer args");
        assert!(args.contains("--v2-signing-enabled true"), "{args}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// apksigner/Java 在 sign 阶段挂起时，必须有硬超时且不得破坏原 APK。
    #[cfg(windows)]
    #[test]
    fn apksigner_sign_timeout_preserves_original_and_cleans_temps() {
        let dir = std::env::temp_dir().join(format!("apk_sign_timeout_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("original.apk");
        std::fs::write(&path, b"original-apk").expect("write original");
        let tool = dir.join("apksigner.cmd");
        std::fs::write(
            &tool,
            r#"@echo off
if "%~1"=="sign" (
  "%SystemRoot%\System32\PING.EXE" 127.0.0.1 -n 4 >nul
  exit /b 0
)
exit /b 0
"#,
        )
        .expect("write hanging signer");

        let (tx, rx) = std::sync::mpsc::channel();
        let task_path = path.clone();
        let task_tool = tool.clone();
        std::thread::spawn(move || {
            let result = sign_apk_v1v2_with_timeout(
                &task_path,
                &task_tool,
                std::time::Duration::from_millis(100),
                std::time::Duration::from_millis(100),
            );
            let _ = tx.send(result);
        });
        let err = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("apksigner 签名超时必须有界返回")
            .expect_err("挂起的签名必须失败");
        assert_eq!(err.code, "APK_SIGNER_FAILED");
        assert!(err.message.contains("签名超时"), "{}", err.message);
        assert_eq!(std::fs::read(&path).expect("read original"), b"original-apk");
        assert!(
            std::fs::read_dir(&dir)
                .expect("read temp dir")
                .flatten()
                .all(|entry| !entry.file_name().to_string_lossy().starts_with(".wte-apk-")),
            "超时后不能残留临时私钥、证书或签名产物"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// sign 成功但 verify 挂起时，也不能替换原 APK 或遗留临时密钥。
    #[cfg(windows)]
    #[test]
    fn apksigner_verify_timeout_preserves_original_and_cleans_temps() {
        let dir = std::env::temp_dir().join(format!("apk_verify_timeout_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("original.apk");
        std::fs::write(&path, b"original-apk").expect("write original");
        let tool = dir.join("apksigner.cmd");
        std::fs::write(
            &tool,
            r#"@echo off
if "%~1"=="verify" (
  "%SystemRoot%\System32\PING.EXE" 127.0.0.1 -n 4 >nul
  exit /b 0
)
set "input="
set "output="
:parse
if "%~1"=="" goto sign
if "%~1"=="--in" set "input=%~2"
if "%~1"=="--out" set "output=%~2"
shift
goto parse
:sign
copy /y "%input%" "%output%" >nul
"#,
        )
        .expect("write signer with hanging verify");

        let (tx, rx) = std::sync::mpsc::channel();
        let task_path = path.clone();
        let task_tool = tool.clone();
        std::thread::spawn(move || {
            let result = sign_apk_v1v2_with_timeout(
                &task_path,
                &task_tool,
                std::time::Duration::from_secs(1),
                std::time::Duration::from_millis(100),
            );
            let _ = tx.send(result);
        });
        let err = rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("apksigner 验签超时必须有界返回")
            .expect_err("挂起的验签必须失败");
        assert_eq!(err.code, "APK_SIGNER_FAILED");
        assert!(err.message.contains("验签超时"), "{}", err.message);
        assert_eq!(std::fs::read(&path).expect("read original"), b"original-apk");
        assert!(
            std::fs::read_dir(&dir)
                .expect("read temp dir")
                .flatten()
                .all(|entry| !entry.file_name().to_string_lossy().starts_with(".wte-apk-")),
            "验签超时后不能残留临时私钥、证书或签名产物"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 即使进程退出码为 0，未明确确认 v1+v2 也必须拒绝替换原 APK。
    #[cfg(windows)]
    #[test]
    fn apksigner_rejects_missing_v2_verification() {
        let dir = std::env::temp_dir().join(format!("apk_verify_v2_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("original.apk");
        std::fs::write(&path, b"original-apk").expect("write original");
        let tool = dir.join("apksigner.cmd");
        std::fs::write(
            &tool,
            r#"@echo off
if "%~1"=="verify" (
  echo Verified using v1 scheme (JAR signing^): true
  echo Verified using v2 scheme (APK Signature Scheme v2^): false
  exit /b 0
)
set "input="
set "output="
:parse
if "%~1"=="" goto sign
if "%~1"=="--in" set "input=%~2"
if "%~1"=="--out" set "output=%~2"
shift
goto parse
:sign
copy /y "%input%" "%output%" >nul
"#,
        )
        .expect("write v2-failing signer");

        let err = sign_apk_v1v2_with_timeout(
            &path,
            &tool,
            std::time::Duration::from_secs(1),
            std::time::Duration::from_secs(1),
        )
        .expect_err("v2 未通过不能报告签名成功");
        assert_eq!(err.code, "APK_SIGNER_FAILED");
        assert_eq!(std::fs::read(&path).expect("read original"), b"original-apk");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn builtin_cert_parses() {
        let (issuer, serial) = issuer_and_serial(CERT_DER).expect("解析证书");
        assert!(issuer.starts_with(&[0x30]), "issuer 应为 SEQUENCE");
        assert!(serial.starts_with(&[0x02]), "serial 应为 INTEGER");
    }

    #[test]
    fn builtin_key_parses() {
        RsaPrivateKey::from_pkcs8_pem(KEY_PEM).expect("解析内置私钥");
    }

    #[test]
    fn pkcs7_is_sequence() {
        let der = build_pkcs7(b"sig").expect("构造 pkcs7");
        assert_eq!(der[0], 0x30, "ContentInfo 应为 SEQUENCE");
        let (_, body, _, _) = tlv(&der, 0).expect("解析 ContentInfo");
        let (first_tag, _, _, _) = tlv(&der, body).expect("解析首个子元素");
        assert_eq!(first_tag, 0x06, "首个子元素应为 signedData OID");
    }

    /// SF 必须为每个条目留摘要段，否则 Android 判为 entry not signed。
    #[test]
    fn sf_covers_every_entry() {
        let dir = std::env::temp_dir().join(format!("apk_sign_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let p = dir.join("t.apk");
        {
            let f = std::fs::File::create(&p).expect("create apk");
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in [
                ("AndroidManifest.xml", "m"),
                ("assets/www/index.html", "<html></html>"),
            ] {
                zw.start_file(name, opts).expect("start entry");
                zw.write_all(body.as_bytes()).expect("write entry");
            }
            zw.finish().expect("finish");
        }

        sign_apk(&p).expect("sign");

        let f = std::fs::File::open(&p).expect("open signed");
        let mut z = zip::ZipArchive::new(f).expect("zip signed");
        assert_eq!(
            z.by_index(0).expect("first entry").name(),
            MANIFEST_NAME,
            "JAR 规范要求 MANIFEST.MF 位于首项，保证 JarInputStream 与 Android 读取一致"
        );
        let mut sf = String::new();
        z.by_name(SF_NAME)
            .expect("has sf")
            .read_to_string(&mut sf)
            .expect("read sf");
        assert!(sf.contains("Name: AndroidManifest.xml"));
        assert!(sf.contains("Name: assets/www/index.html"));
    }
}
