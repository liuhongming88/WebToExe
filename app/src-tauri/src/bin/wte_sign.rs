//! wte_sign —— 发布签名工具（自身完整性校验配套）。
//!
//! 用法：`wte_sign <私钥路径> <exe路径> [trusted_comment]`
//!
//! 对 `web-to-exe.exe` 用 minisign **prehashed** 签名（与项目既有 `.sig` 发布签名同格式），
//! 生成 `<exe>.sig`（与 exe 同目录）。发布流程：
//!   1. `cargo build --release` 得到 target/release/web-to-exe.exe
//!   2. `cargo run --release --bin wte_sign -- <私钥> <exe>` 生成 `<exe>.sig`
//!   3. 把 `<exe>.sig` 随安装包分发（exe 同目录或 `resources/`），
//!      运行时 `gateway::integrity::verify_self_integrity()` 验签，失败闪退。
//!
//! 私钥：`webtoexe-nopass.key`（nopass / Ed25519 / minisign prehashed，空密码）。

use std::path::Path;
use std::process::exit;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // --verify 模式：鲁棒校验「已签 exe 是否真的能通过验签」（复用运行时同一套 verify）。
    if args.len() >= 2 && args[1] == "--verify" {
        if args.len() < 3 {
            eprintln!("用法: wte_sign --verify <exe路径> [sig路径]");
            exit(2);
        }
        let exe_path = &args[2];
        let exe = std::path::Path::new(exe_path);
        let result = if let Some(sig) = args.get(3) {
            web_to_exe_lib::gateway::integrity::verify_exe_with(exe, std::path::Path::new(sig))
        } else {
            web_to_exe_lib::gateway::integrity::verify_exe(exe)
        };
        match result {
            Ok(()) => {
                println!("[verify] PASS: {} 验签通过（与分发 .sig 字节一致）", exe_path);
                exit(0);
            }
            Err(e) => {
                eprintln!("[verify] FAIL: {} 验签失败: {e}", exe_path);
                eprintln!("[verify] 提示：若为「3 字节 bundle-type patch」错位，说明签名与最终安装字节不一致，发版前必须修复。");
                exit(1);
            }
        }
    }
    if args.len() < 3 {
        eprintln!("用法: wte_sign <私钥路径> <exe路径> [trusted_comment]");
        eprintln!("示例: wte_sign C:\\Users\\<user>\\.tauri\\webtoexe-nopass.key target\\release\\web-to-exe.exe");
        exit(2);
    }
    let key_path = &args[1];
    let exe_path = &args[2];
    let trusted_comment = args.get(3).map(|s| s.as_str());

    // nopass 私钥：空密码。密钥文件按项目约定可能是 base64 包装的一行，
    // 先 decode_key_file 还原成标准 minisign 文件再解析。
    let raw = match std::fs::read_to_string(key_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("私钥文件读取失败 {key_path}: {e}");
            exit(1);
        }
    };
    let content = web_to_exe_lib::gateway::integrity::decode_key_file(&raw);
    let sk = match minisign::SecretKeyBox::from_string(&content)
        .and_then(|skb| skb.into_secret_key(Some(String::new())))
    {
        Ok(sk) => sk,
        Err(e) => {
            eprintln!("私钥解析/解密失败 {key_path}: {e}");
            eprintln!("提示：nopass 用空密码；若私钥加密请用带密码入口");
            exit(1);
        }
    };
    let pk = match minisign::PublicKey::from_secret_key(&sk) {
        Ok(pk) => pk,
        Err(e) => {
            eprintln!("公钥派生失败: {e}");
            exit(1);
        }
    };
    let file = match std::fs::File::open(exe_path) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("打开 exe 失败 {exe_path}: {e}");
            exit(1);
        }
    };
    let sig = match minisign::sign(Some(&pk), &sk, file, trusted_comment, None) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("签名失败: {e}");
            exit(1);
        }
    };
    let sig_path = Path::new(exe_path).with_extension("sig");
    if let Err(e) = std::fs::write(&sig_path, sig.to_string()) {
        eprintln!("写入签名文件失败 {}: {e}", sig_path.display());
        exit(1);
    }
    let keyid = u64::from_le_bytes(pk.keynum().try_into().unwrap_or([0u8; 8]));
    println!("已签名 -> {}", sig_path.display());
    println!("公钥 keyid: {keyid:016X}");
}
