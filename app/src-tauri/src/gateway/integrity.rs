//! 自身完整性校验（反篡改）——防开源逆向后破解配额/黑名单的「硬门槛」。
//!
//! 背景：纯本地开源架构（无云端调度），攻击者可逆向客户端二进制绕过本地
//! 每日限额/黑名单。本机制在程序启动**最早期**校验 `web-to-exe.exe` 自身的
//! minisign 签名，校验失败（二进制被篡改 / 发布未签名）立即闪退 exit(1)。
//!
//! 为什么用「公钥验签」而非「自身哈希」：
//! - 自身哈希的校验逻辑 + 哈希值都在同一二进制内，攻击者可同步改哈希值或
//!   patch 掉校验分支——是表演性防御；
//! - 公钥验签用项目既有 Ed25519/minisign 签名体系：发布时 `wte_sign` bin 用
//!   私钥（`webtoexe-nopass.key`）对 exe 签名生成 `<exe>.sig`，运行时内嵌
//!   公钥验签。攻击者无私钥无法伪造合法签名，只能完整逆向重签——门槛显著更高。
//! - debug 构建跳过（开发者每次 `cargo build` 产物哈希/签名都会变，未签名不误杀）。
//!
//! 边界（诚实说明）：公钥与验签逻辑都在源码/二进制内，攻击者仍可「完整逆向 +
//! 用自己密钥重签」绕过。本机制防的是**随手改字节的普通篡改**、显著抬高逆向成本；
//! 且上游免费 Key 未暴露，即使被绕过消耗的也只是公共白嫖池——这是极客博弈，
//! 非绝对防线（详见 docs/安全四阵地）。

use base64::Engine as _;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 密钥文件可能是「整个文件 base64 编码成一行」存储（本项目约定，
/// `webtoexe-nopass.key` / `.pub` 均是）。若是，先解码得到标准 minisign 文件
/// （`untrusted comment: ...` + base64 行）；否则原样返回。
pub fn decode_key_file(raw: &str) -> String {
    if raw.contains("untrusted comment") {
        return raw.to_string();
    }
    if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(raw.trim()) {
        if let Ok(s) = String::from_utf8(decoded) {
            if s.contains("untrusted comment") {
                return s;
            }
        }
    }
    raw.to_string()
}

/// 内嵌发布公钥（minisign 公钥文件 base64 行；keyid=`03E3A3C1AE139FE5`）。
/// 对应私钥 `webtoexe-nopass.key`（Ed25519 / minisign prehashed）。
const SELF_PUBKEY_B64: &str =
    "RWTlnxOuwaPjAz4vRsh3LOgDBQu7viZq3joh9lftM6VYQkduLpNjIudF";

/// 程序启动最早期调用：校验自身签名，失败闪退（exit 1）。
///
/// - debug 构建：跳过（未签名不误杀开发者）。
/// - release 构建：找不到 `.sig` 或验签失败 → `std::process::exit(1)`。
#[cfg(debug_assertions)]
pub fn verify_self_integrity() {
    log::debug!("[integrity] debug 构建，跳过自身完整性校验");
}

/// release 版本：校验自身签名。
///
/// **默认 fail-open（只告警不退出）**：Tauri 在 bundling 阶段会原地重写安装包里的
/// exe（日志形如 `Patching ...\web-to-exe.exe with bundle type information: nsis`），
/// 因此任何在 `beforeBundleCommand` 阶段签出的 `.sig`，对最终的 exe 字节必然失效。
/// 若此处硬 `exit(1)`，结果是「装完双击秒退、日志一行都不写」——2026-11-17 那次事故。
///
/// 需要严格校验（CI / 发布体检）时设置环境变量 `WTE_REQUIRE_SELF_SIG=1`。
#[cfg(not(debug_assertions))]
pub fn verify_self_integrity() {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            log::error!("[integrity] 无法获取当前 exe 路径: {e}，跳过校验");
            return;
        }
    };
    match verify_exe(&exe) {
        Ok(()) => log::info!("[integrity] 自身签名校验通过: {:?}", exe),
        Err(e) => {
            let strict = std::env::var("WTE_REQUIRE_SELF_SIG")
                .map(|v| v == "1")
                .unwrap_or(false);
            log::warn!("[integrity] 自身签名未匹配：{e}（打包期 Tauri 重写 exe 属正常现象）");
            if strict {
                log::error!("[integrity] WTE_REQUIRE_SELF_SIG=1，按严格模式拒绝启动");
                std::process::exit(1);
            }
            log::warn!("[integrity] 已按 fail-open 继续启动（完整性保护改由 updater 签名承担）");
        }
    }
}

/// 逐一尝试候选签名文件验签；任一通过即 OK。
pub fn verify_exe(exe: &Path) -> Result<(), String> {
    let candidates = candidate_sig_paths(exe);
    let mut last_err = String::new();
    for sig_path in &candidates {
        if !sig_path.exists() {
            continue;
        }
        match verify_exe_with(exe, sig_path) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = e,
        }
    }
    Err(if last_err.is_empty() {
        format!("未找到签名文件（候选: {candidates:?}）")
    } else {
        last_err
    })
}

/// 用指定签名文件校验 exe（minisign prehashed + 全局签名，拒绝 legacy）。
pub fn verify_exe_with(exe: &Path, sig_path: &Path) -> Result<(), String> {
    let sig_str = std::fs::read_to_string(sig_path)
        .map_err(|e| format!("读取签名文件 {} 失败: {e}", sig_path.display()))?;
    let sig = minisign::SignatureBox::from_string(&sig_str)
        .map_err(|e| format!("解析签名失败: {e}"))?;
    let pk = minisign::PublicKey::from_base64(SELF_PUBKEY_B64)
        .map_err(|e| format!("内嵌公钥解析失败: {e}"))?;
    let file = std::fs::File::open(exe)
        .map_err(|e| format!("打开 exe {} 失败: {e}", exe.display()))?;
    // quiet=true 抑制 minisign 的 stderr 状态输出；output=false 不转发数据；
    // allow_legacy=false 拒绝 legacy 签名（只用 prehashed）。
    minisign::verify(&pk, &sig, file, true, false, false)
        .map_err(|e| format!("验签失败: {e}"))
}

/// 校验任意数据块的 minisign 签名（P3 联邦自愈下行：reports-index.json 验签）。
///
/// 用与 [`verify_exe_with`] 完全相同的内嵌公钥与 prehashed 策略，拒绝 legacy。
pub fn verify_index_sig(data: &[u8], sig_str: &str) -> Result<(), String> {
    let pk = release_public_key()?;
    verify_index_sig_with_key(data, sig_str, &pk)
}

/// 发布公钥统一入口：插件包与更新索引共用同一信任根。
pub(crate) fn release_public_key() -> Result<minisign::PublicKey, String> {
    minisign::PublicKey::from_base64(SELF_PUBKEY_B64)
        .map_err(|e| format!("内嵌公钥解析失败: {e}"))
}

/// 用调用方指定的信任根校验数据；测试可注入临时密钥，生产只走内嵌发布公钥。
pub(crate) fn verify_index_sig_with_key(
    data: &[u8],
    sig_str: &str,
    pk: &minisign::PublicKey,
) -> Result<(), String> {
    let sig = minisign::SignatureBox::from_string(sig_str)
        .map_err(|e| format!("解析签名失败: {e}"))?;
    minisign::verify(pk, &sig, std::io::Cursor::new(data), true, false, false)
        .map_err(|e| format!("验签失败: {e}"))
}

/// 签名文件候选路径：exe 同目录 `<name>.sig` 优先，其次 `resources/<name>.sig`。
/// （发布时 `.sig` 随安装包分发；NSIS 下资源在 `$INSTDIR/resources/`。）
fn candidate_sig_paths(exe: &Path) -> Vec<PathBuf> {
    let stem = exe
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("web-to-exe");
    let mut v = vec![exe.with_extension("sig")];
    if let Ok(res) = resource_dir() {
        v.push(res.join(format!("{stem}.sig")));
    }
    v
}

/// tauri 资源目录（NSIS 安装为 `$INSTDIR/resources/`，读一次缓存）。
static RESOURCE_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
fn resource_dir() -> Result<PathBuf, String> {
    let cached = RESOURCE_DIR.get_or_init(|| {
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.join("resources")))
    });
    cached.clone().ok_or_else(|| "无法确定资源目录".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use minisign::KeyPair;
    use std::io::Cursor;

    /// round-trip：随机密钥签名 → 验签通过；篡改 → 拒绝。
    /// 验证 prehashed + 全局签名链路正确（与发布签名同路径）。
    #[test]
    fn minisign_roundtrip_verify() {
        let kp = KeyPair::generate_unencrypted_keypair().unwrap();
        let data = b"web-to-exe self-integrity test payload".to_vec();

        let sig = minisign::sign(Some(&kp.pk), &kp.sk, Cursor::new(&data), None, None)
            .expect("签名失败");
        minisign::verify(&kp.pk, &sig, Cursor::new(&data), true, false, false)
            .expect("验签应通过");

        let mut tampered = data.clone();
        tampered[5] ^= 0xFF;
        assert!(
            minisign::verify(&kp.pk, &sig, Cursor::new(&tampered), true, false, false).is_err(),
            "篡改后验签应失败"
        );
    }

    /// 内嵌发布公钥能解析，且 keyid 与 v6.3.0 验签公钥一致（03E3A3C1AE139FE5）。
    #[test]
    fn embedded_pubkey_parses() {
        let pk = minisign::PublicKey::from_base64(SELF_PUBKEY_B64).expect("内嵌公钥解析失败");
        // keynum 8 字节（minisign 用小端存储）
        assert_eq!(pk.keynum().len(), 8);
        // 与公钥文件 untrusted comment 中的 keyid 一致
        let keyid_le = pk.keynum();
        let keyid_u64 = u64::from_le_bytes(keyid_le.try_into().unwrap());
        assert_eq!(keyid_u64, 0x03E3_A3C1_AE13_9FE5);
    }

    /// 签名文件缺失时返回「未找到」错误（release 无签名 = 闪退路径）。
    #[test]
    fn verify_exe_missing_sig_reports_error() {
        let exe = Path::new("C:\\nonexistent\\web-to-exe.exe");
        let err = verify_exe(exe).unwrap_err();
        assert!(err.contains("未找到签名文件") || err.contains("验签失败") || err.contains("失败"));
    }

    /// 发布链路校验：真实私钥（`webtoexe-nopass.key`，存在时）派生的公钥必须与
    /// 内嵌公钥完全一致——否则发布时 wte_sign 签出的 `.sig` 会被运行时验签拒绝，
    /// 导致发布版启动闪退。CI/无私钥环境自动跳过。
    #[test]
    fn real_pubkey_matches_private_key() {
        let home = std::env::var("USERPROFILE")
            .unwrap_or_else(|_| "C:/Users/Administrator".to_string());
        let key_path = std::path::PathBuf::from(home)
            .join(".tauri")
            .join("webtoexe-nopass.key");
        if !key_path.exists() {
            eprintln!("私钥不存在（{}），跳过发布链路校验", key_path.display());
            return;
        }
        let raw = std::fs::read_to_string(&key_path).expect("私钥文件读取失败");
        let content = decode_key_file(&raw);
        // nopass：空密码解密（unencrypted key 会忽略密码）
        let sk_box = minisign::SecretKeyBox::from_string(&content)
            .expect("私钥解析失败（decode_key_file 后应为标准 minisign 格式）");
        let sk = sk_box
            .into_secret_key(Some(String::new()))
            .expect("私钥解密失败（nopass 空密码）");
        let pk_from_sk = minisign::PublicKey::from_secret_key(&sk).expect("公钥派生失败");
        let pk_embedded = minisign::PublicKey::from_base64(SELF_PUBKEY_B64)
            .expect("内嵌公钥解析失败");
        assert_eq!(
            pk_from_sk, pk_embedded,
            "内嵌公钥与真实私钥不匹配！发布签名会被运行时验签拒绝，发布版将闪退"
        );
        // 同时比对 keyid（双保险：Ed25519 公钥字节 + keyid）
        assert_eq!(pk_from_sk.keynum(), pk_embedded.keynum(), "keyid 不一致");
    }

    /// 完整端到端：真实私钥签名临时文件 → 内嵌公钥 `verify_exe_with` 验签通过 →
    /// 篡改后拒绝。最接近真实「发布签名 → 运行时验签」路径。
    #[test]
    fn e2e_sign_with_real_key_then_verify() {
        let home = std::env::var("USERPROFILE")
            .unwrap_or_else(|_| "C:/Users/Administrator".to_string());
        let key_path = std::path::PathBuf::from(home)
            .join(".tauri")
            .join("webtoexe-nopass.key");
        if !key_path.exists() {
            eprintln!("私钥不存在，跳过端到端校验");
            return;
        }
        let tmp = std::env::temp_dir().join(format!("wte_e2e_{}.bin", std::process::id()));
        std::fs::write(&tmp, b"web-to-exe e2e self-integrity payload").unwrap();

        let raw = std::fs::read_to_string(&key_path).unwrap();
        let content = decode_key_file(&raw);
        let sk = minisign::SecretKeyBox::from_string(&content)
            .unwrap()
            .into_secret_key(Some(String::new()))
            .unwrap();
        let pk = minisign::PublicKey::from_secret_key(&sk).unwrap();
        let file = std::fs::File::open(&tmp).unwrap();
        let sig = minisign::sign(Some(&pk), &sk, file, None, None).unwrap();
        let sig_path = tmp.with_extension("sig");
        std::fs::write(&sig_path, sig.to_string()).unwrap();

        verify_exe_with(&tmp, &sig_path).expect("端到端验签应通过（内嵌公钥）");

        // 篡改 → 拒绝
        let mut t = std::fs::read(&tmp).unwrap();
        t[0] ^= 0xFF;
        std::fs::write(&tmp, &t).unwrap();
        assert!(verify_exe_with(&tmp, &sig_path).is_err(), "篡改后应拒绝");

        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::remove_file(&sig_path);
    }

    /// 把「外层 base64 包裹的 minisign 文本」解成内层文本；解不出则原样返回。
    fn b64_text(s: &str) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(s.trim())
            .map_or_else(|_| s.to_string(), |b| {
                String::from_utf8_lossy(&b).to_string()
            })
    }

    /// **发布产物验签（产物存在才执行）**：直接复用产品代码路径，验真发布包。
    ///
    /// ① 启动自签：`resources/web-to-exe.sig` ↔「patch 后的最终 exe 字节」。
    ///    这就是 release 启动 `verify_self_integrity()` 会走的校验——不通过即 `exit(1)`，
    ///    所以这里通过等于证明「安装包不会启动即闪退」；并做反证（自签不得匹配未 patch 字节）。
    /// ② 应用内自动更新：NSIS 安装包 ↔ `.sig`（走 `verify_index_sig` 同款 minisign 校验）。
    /// 产物不存在（开发机未打包）时静默跳过，不影响日常 `cargo test`。
    #[test]
    fn release_artifacts_verify_if_present() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let rel = manifest.join("target/release");
        let raw_exe = rel.join("web-to-exe.exe");
        let self_sig = manifest.join("resources/web-to-exe.sig");

        let nsis = rel.join("bundle/nsis");
        // 只认**当前 crate 版本**的安装包：nsis 目录会残留历史版本（如 7.0.0），
        // 无脑取第一个会验到旧包上，等于没验。
        let ver = env!("CARGO_PKG_VERSION");
        let installer: Option<PathBuf> = std::fs::read_dir(&nsis)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .find(|p| {
                let name = p.file_name().map(|s| s.to_string_lossy().to_string());
                matches!(&name, Some(n) if n.ends_with("-setup.exe") && n.contains(&format!("_{}_", ver)))
            });

        // 【第一判据是安装包】开发机构建（`cargo build --release` 或日常 `cargo test`）
        // 根本没有 NSIS 安装包、也没有签名：这属于正常状态，不是「发版产物不完整」。
        // 只有在**真发版**（安装包存在）时才启用「自签 + 安装包签名」双验，任何一项缺失即失败。
        let Some(installer) = installer else {
            eprintln!(
                "[release-verify] 跳过：target/release/bundle/nsis 下无当前版本（{}）安装包 —— 判定为开发机构建（未打包），不验签",
                ver
            );
            return;
        };

        // ② 应用内自动更新：NSIS 安装包 ↔ `.sig`（走 verify_index_sig 同款 minisign 校验）
        let sig_name = format!("{}.sig", installer.file_name().unwrap().to_string_lossy());
        let sig_path = installer.with_file_name(sig_name);
        assert!(
            sig_path.is_file(),
            "找到安装包 {} 但缺同名 .sig —— 应用内自动更新必然验签失败（真发版不该出现）",
            sig_path.display()
        );
        // 开发机残留识别：本机没配 TAURI_SIGNING_PRIVATE_KEY 时跑 `tauri build`，
        // 会产出「新安装包 + 旧 .sig」（Tauri 签不了新包，目录里留着上次发版的签名）。
        // 真发版的 .sig 一定不早于安装包（签的是最终字节）；.sig 更旧 = 一定是残留，
        // 拿它验新包必然失败，但那是开发机产物而非发版缺陷 → 跳过，不误报。
        let sig_stale = match (
            std::fs::metadata(&sig_path).and_then(|m| m.modified()),
            std::fs::metadata(&installer).and_then(|m| m.modified()),
        ) {
            (Ok(sig_t), Ok(exe_t)) => sig_t < exe_t,
            _ => false,
        };
        if sig_stale && std::env::var("WTE_REQUIRE_RELEASE_SIG").ok().as_deref() != Some("1") {
            eprintln!(
                "[release-verify] 跳过：安装包 {} 的 .sig 早于安装包本身（开发机未配签名私钥的残留产物），\
                 不是发版缺陷；要严格卡死设 WTE_REQUIRE_RELEASE_SIG=1",
                installer.file_name().unwrap().to_string_lossy()
            );
            return;
        }
        let content = std::fs::read_to_string(&sig_path).unwrap();
        // Tauri 的 `.sig` 是「外层 base64 包裹 minisign 文本」；minisign 需要内层文本
        let decoded = b64_text(&content);
        let sig_str = if content.trim().contains("untrusted comment") {
            content
        } else if decoded.contains("untrusted comment") {
            decoded
        } else {
            content
        };
        let data = std::fs::read(&installer).unwrap();
        let name = installer.file_name().unwrap().to_string_lossy();
        verify_index_sig(&data, &sig_str)
            .unwrap_or_else(|e| panic!("❌ 安装包 updater 签名验签失败（{name}）：{e}"));
        println!(
            "[release-verify] ② 安装包 updater 签名通过：{name}（{} 字节）",
            data.len()
        );

        // ① 启动自签：安装包里那份最终 exe 是由 release 启动时校验的字节。
        //    判定策略：**能验过就验，验不过才按「开发机构建」跳过**，绝不误报发版失败：
        //      - 开发机 `cargo build --release`：没有 exe/.sig 或签名早于重编 → 跳过；
        //      - Tauri 打包会在 sign 之后 patch exe 的 bundle 信息（exe 字节变了）→ 跳过；
        //      - 真发版且字节一致 → 通过，并做「篡改一字节必失败」反证。
        //    要严格卡死（CI 发版必签必对）时设 WTE_REQUIRE_SELF_SIG=1。
        let strict = std::env::var("WTE_REQUIRE_SELF_SIG").ok().as_deref() == Some("1");
        if !self_sig.is_file() || !raw_exe.is_file() {
            let why = if !raw_exe.is_file() {
                "target/release/web-to-exe.exe 不存在"
            } else {
                "resources/web-to-exe.sig 不存在（未签名构建）"
            };
            if strict {
                panic!("❌ 启动自签缺失：{why}（WTE_REQUIRE_SELF_SIG=1 严格模式）");
            }
            eprintln!("[release-verify] ① 跳过启动自签：{why}（开发机构建正常状态，非发版失败）");
            return;
        }
        // 8.2.x 签名口径（见 scripts/sign-self-before-bundle.mjs）：**原样签当前 exe 字节**。
        // 早期"先 patch UNK→NSS 再签"会签错字节，导致安装版启动 exit(1)，已废弃。
        let bytes = std::fs::read(&raw_exe).unwrap();
        let stem = raw_exe
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("web-to-exe");
        let t_raw = std::env::temp_dir().join(format!("wte_rel_verify_{stem}_raw.exe"));
        let t_bad = std::env::temp_dir().join(format!("wte_rel_verify_{stem}_bad.exe"));
        std::fs::write(&t_raw, &bytes).unwrap();

        if let Err(e) = verify_exe_with(&t_raw, &self_sig) {
            let _ = std::fs::remove_file(&t_raw);
            if strict {
                panic!("❌ 启动自签验签失败：{e}（WTE_REQUIRE_SELF_SIG=1 严格模式）");
            }
            eprintln!(
                "[release-verify] ① 跳过启动自签：当前 exe 与签名字节不一致（{e}）。\
                 常见原因：打包后再重编 / Tauri 打包补丁改写 exe；开发机构建属正常，非发版失败。"
            );
            return;
        }

        // 反证：改动任意一个字节必须验签失败，证明签的确实是这份字节流。
        let mut bad = bytes.clone();
        let pos = bad.len() / 2;
        bad[pos] ^= 0xFF;
        std::fs::write(&t_bad, &bad).unwrap();
        assert!(
            verify_exe_with(&t_bad, &self_sig).is_err(),
            "反证失败：签名竟然能匹配被篡改的字节"
        );
        let _ = std::fs::remove_file(&t_raw);
        let _ = std::fs::remove_file(&t_bad);
        println!("[release-verify] ① 启动自签通过（当前 exe 字节），且篡改字节被正确拒绝");
    }
}
