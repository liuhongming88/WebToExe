//! wte-evolve-launcher —— L7 自举进化的旁路监督启动器（独立进程）。
//!
//! 职责：主程序把「备份 → 替换 exe → 拉起新版本」交给本启动器执行，因为
//! **只有独立于主程序的进程，才能在“新版本自己崩溃”时兜底回滚**。
//!
//! 流程（全程无窗口）：
//!   1. 读 `transaction.json`；
//!   2. 等主程序退出、文件锁释放；
//!   3. 备份当前 exe → `.bak`（已存在则不覆盖，保住唯一回滚点）；
//!   4. 原子替换：新 exe 落位 + 新 `.sig` 落位；
//!   5. 拉起新版本，宽限窗内监控；
//!   6. 宽限窗内退出（崩溃）→ 用 `.bak` 回滚 → 拉起安全版本 → 写 failed_rolled_back；
//!      宽限窗后仍存活 → 写 applied，启动器退出（新版本继续独立运行）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tx {
    session_id: String,
    live_exe: String,
    new_exe: String,
    new_sig: String,
    backup_path: String,
    grace_ms: u64,
    result_path: String,
}

fn write_result(tx: &Tx, ok: bool, message: &str) {
    let body = serde_json::json!({
        "sessionId": tx.session_id,
        "ok": ok,
        "message": message,
        "ts": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
    });
    if let Some(parent) = Path::new(&tx.result_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&tx.result_path, serde_json::to_string_pretty(&body).unwrap_or_default());
}

/// 等文件锁释放：反复尝试「打开为写」直到成功或超时。
fn wait_for_unlock(path: &Path, timeout_ms: u64) -> bool {
    let start = Instant::now();
    loop {
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(path) {
            drop(f);
            return true;
        }
        if start.elapsed().as_millis() as u64 >= timeout_ms {
            return false;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// 原子替换：先写临时文件再 rename，避免半截二进制。
fn atomic_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = dst.with_extension("evolve_tmp");
    let _ = std::fs::remove_file(&tmp);
    std::fs::copy(src, &tmp)?;
    std::fs::rename(&tmp, dst)?;
    Ok(())
}

fn spawn(exe: &Path) -> std::io::Result<std::process::Child> {
    Command::new(exe)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

fn run(tx: Tx) {
    let live = PathBuf::from(&tx.live_exe);
    let new_exe = PathBuf::from(&tx.new_exe);
    let new_sig = PathBuf::from(&tx.new_sig);
    let backup = PathBuf::from(&tx.backup_path);

    // 1. 等旧主进程退出（文件锁释放）
    if !wait_for_unlock(&live, 15_000) {
        write_result(&tx, false, "等待旧版本释放文件锁超时，未应用补丁");
        return;
    }

    // 2. 备份旧 exe（唯一回滚点，绝不覆盖）
    if !backup.exists() {
        if let Err(e) = std::fs::copy(&live, &backup) {
            write_result(&tx, false, &format!("备份旧版本失败：{e}"));
            return;
        }
    }

    // 3. 原子替换 exe + sig
    if let Err(e) = atomic_replace(&new_exe, &live) {
        write_result(&tx, false, &format!("替换新版本失败：{e}"));
        return;
    }
    if new_sig.exists() {
        let _ = std::fs::copy(&new_sig, live.with_extension("sig"));
    }

    // 4. 拉起新版本
    let mut child = match spawn(&live) {
        Ok(c) => c,
        Err(e) => {
            // 新版本起不来 → 立即回滚
            let _ = atomic_replace(&backup, &live);
            let _ = spawn(&live);
            write_result(&tx, false, &format!("新版本启动失败，已退回安全版本：{e}"));
            return;
        }
    };

    // 5. 宽限窗监控：健康 GUI 进程应常驻；宽限窗内退出 = 崩溃
    let grace = Duration::from_millis(tx.grace_ms.max(10_000));
    let start = Instant::now();
    let mut crashed = false;
    loop {
        if let Some(_status) = child.try_wait().ok().flatten() {
            crashed = true;
            break;
        }
        if start.elapsed() >= grace {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    if crashed {
        // 6. 回滚 + 拉起安全版本
        if let Err(e) = atomic_replace(&backup, &live) {
            write_result(&tx, false, &format!("回滚失败（请手动恢复 .bak）：{e}"));
            return;
        }
        let _ = spawn(&live);
        write_result(&tx, false, "本次进化失败，已退回安全版本");
    } else {
        write_result(&tx, true, "进化成功，已应用新版本");
    }
}

fn main() {
    let tx_path = std::env::args().nth(1).unwrap_or_default();
    if tx_path.is_empty() {
        return;
    }
    let tx: Tx = match std::fs::read_to_string(&tx_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
    {
        Some(t) => t,
        None => return,
    };
    run(tx);
}
