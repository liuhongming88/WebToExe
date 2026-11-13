//! APK v1（JAR）签名。
//!
//! 壳模板被改写后，原有的 v2/v3 签名必然失效，手机端会拒绝安装
//! （INSTALL_PARSE_FAILED_NO_CERTIFICATES）。这里用内置的调试密钥
//! 重新生成 META-INF/MANIFEST.MF + CERT.SF + CERT.RSA 三个条目，
//! 不依赖用户机器上的 JDK / apksigner。
//!
//! 说明：targetSdk 固定为 29，Android 只要求 targetSdk ≥ 30 的包必须用 v2+，
//! 因此 v1 签名在侧载安装场景下是有效的。

use std::io::{Read, Write};
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::DecodePrivateKey;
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

/// 对已生成的 APK 原地重签：丢弃模板旧签名条目，重新计算摘要并写入新签名。
pub fn sign_apk(path: &Path) -> Result<(), AppError> {
    let fail = |msg: &str, e: String| AppError::new("COMPILE_FAILED", msg).with_detail(e);

    // 1. 读出除 META-INF 之外的全部条目
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    {
        let f = std::fs::File::open(path).map_err(|e| fail("读取待签名 APK 失败", e.to_string()))?;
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
        sec.extend_from_slice(format!("SHA-256-Digest: {}\r\n\r\n", STANDARD.encode(digest)).as_bytes());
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
            format!("SHA-256-Digest: {}\r\n\r\n", STANDARD.encode(Sha256::digest(sec))).as_bytes(),
        );
    }
    let sf_bytes = sf;

    // 4. CERT.RSA：对 CERT.SF 的 PKCS#7 分离签名
    let key = RsaPrivateKey::from_pkcs8_pem(KEY_PEM)
        .map_err(|e| fail("解析内置签名密钥失败", e.to_string()))?;
    let signing_key = SigningKey::<Sha256>::new(key);
    let signature = signing_key.sign(&sf_bytes).to_vec();
    let cert_rsa = build_pkcs7(&signature)?;

    // 5. 重写 zip：原条目 + 新签名条目
    let tmp = path.with_extension("apk.tmp");
    {
        let f = std::fs::File::create(&tmp).map_err(|e| fail("创建临时 APK 失败", e.to_string()))?;
        let mut zout = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);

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
        zout.finish().map_err(|e| fail("完成签名 APK 写入失败", e.to_string()))?;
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
        der_tlv(0x31, &alg_sha256),           // digestAlgorithms SET
        seq(vec![OID_DATA.to_vec()]),         // contentType = data
        der_tlv(0xA0, CERT_DER),              // certificates [0] IMPLICIT
        der_tlv(0x31, &signer_info),          // signerInfos SET
    ]);

    Ok(seq(vec![
        OID_SIGNED_DATA.to_vec(),
        der_tlv(0xA0, &signed_data), // [0] EXPLICIT
    ]))
}

const NULL: [u8; 2] = [0x05, 0x00];
const INT_ONE: [u8; 3] = [0x02, 0x01, 0x01];

/// OID 1.2.840.113549.1.7.2（signedData）
const OID_SIGNED_DATA: [u8; 11] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07, 0x02];
/// OID 1.2.840.113549.1.7.1（data）
const OID_DATA: [u8; 11] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x07, 0x01];
/// OID 2.16.840.1.101.3.4.2.1（SHA-256）
const OID_SHA256: [u8; 11] = [0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
/// OID 1.2.840.113549.1.1.11（sha256WithRSAEncryption）
const OID_SHA256_RSA: [u8; 11] =
    [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x0B];

fn der_len(n: usize) -> Vec<u8> {
    if n < 0x80 {
        vec![n as u8]
    } else if n < 0x100 {
        vec![0x81, n as u8]
    } else if n < 0x10000 {
        vec![0x82, (n >> 8) as u8, (n & 0xFF) as u8]
    } else {
        vec![0x83, (n >> 16) as u8, ((n >> 8) & 0xFF) as u8, (n & 0xFF) as u8]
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
        let mut sf = String::new();
        z.by_name(SF_NAME).expect("has sf").read_to_string(&mut sf).expect("read sf");
        assert!(sf.contains("Name: AndroidManifest.xml"));
        assert!(sf.contains("Name: assets/www/index.html"));
    }
}
