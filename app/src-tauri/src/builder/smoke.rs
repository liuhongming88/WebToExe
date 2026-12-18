//! G07 产物探活裁决层：把「编译退出码为 0」升级为「产物可启动」的确定结论。
//!
//! 现有 `run_exe_probe` 已经负责真跑一次（退出码 / 超时 / stdout / 秒退 / 窗口像素），
//! 本模块只做两件事，避免重复拉起进程：
//!   ① 纯函数 `judge` 把探针事实收敛成一句可读结论（ok / exitCode / aliveMs / windowTitle / reason）；
//!   ② `probe_artifact` 命令：调用一次探针 + 窗口标题，返回统一裁决，供构建结束/产物中心复用。
//!
//! 判定口径与前端 runtime.ts / verify.ts 保持一致：
//!   - 非 0 退出码 → 失败；
//!   - 异常秒退（0 退出、<0.5s、无输出）→ 失败（启动器除外）；
//!   - GUI 超时驻留但窗口空白（深度探针抓不到内容）→ 失败；
//!   - 超时驻留 / 正常 0 退出 → 成功。

use crate::error::AppError;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SmokeVerdict {
    /// 产物是否可启动
    pub ok: bool,
    /// 进程退出码（超时被 Kill 时为 None）
    pub exit_code: Option<i32>,
    /// 实际存活时长（毫秒）
    pub alive_ms: u64,
    /// 超时驻留时抓到的窗口标题（控制台程序 / 已退出程序为 None）
    pub window_title: Option<String>,
    /// 一句话结论（可直接写日志 / 回传）
    pub reason: String,
}

/// 探针事实（纯数据，便于单测覆盖所有分支）。
pub struct SmokeFacts<'a> {
    /// H5 套壳启动器：唤起浏览器后自身退出属设计行为
    pub launcher: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub instant_exit: bool,
    pub alive_ms: u64,
    pub window_title: Option<&'a str>,
    /// 深度探针：找到了窗口但内容空白（白屏 / 黑屏 / 单色）
    pub blank_window: bool,
    /// 失败时用于补充证据的 stderr 尾部
    pub stderr: &'a str,
}

/// 把探针事实裁决为可启动结论（纯函数）。
pub fn judge(f: &SmokeFacts<'_>) -> SmokeVerdict {
    let tail = || {
        let t = f.stderr.trim();
        if t.is_empty() {
            String::new()
        } else {
            format!("：{}", t.chars().take(300).collect::<String>())
        }
    };
    let verdict = |ok: bool, reason: String| SmokeVerdict {
        ok,
        exit_code: f.exit_code,
        alive_ms: f.alive_ms,
        window_title: f.window_title.map(|s| s.to_string()),
        reason,
    };

    if !f.timed_out {
        if let Some(code) = f.exit_code {
            if code != 0 {
                return verdict(false, format!("产物启动即异常退出（退出码 {}）{}", code, tail()));
            }
        }
    }
    if f.instant_exit && !f.launcher {
        return verdict(
            false,
            "产物异常秒退：退出码 0、运行不足 0.5 秒且无任何输出".to_string(),
        );
    }
    if f.timed_out && f.blank_window {
        return verdict(
            false,
            "程序运行到超时但窗口内容空白（白屏 / 黑屏 / 单色），用户看不到界面".to_string(),
        );
    }
    if f.launcher {
        return verdict(true, "启动器已唤起浏览器并投递页面（按设计退出）".to_string());
    }
    if f.timed_out {
        let where_ = match f.window_title {
            Some(t) if !t.trim().is_empty() => format!("，窗口「{}」", t.trim()),
            _ => String::new(),
        };
        return verdict(
            true,
            format!("产物可启动：持续运行 {}ms 未退出{}", f.alive_ms, where_),
        );
    }
    if f.exit_code == Some(0) {
        return verdict(true, format!("产物可启动：运行结束（{}ms）", f.alive_ms));
    }
    verdict(
        false,
        format!("进程被异常终止，未返回退出码（可能触发运行时断言或被强制结束）{}", tail()),
    )
}

/// 取指定进程名下最大可见窗口的标题（用于「GUI 程序真的画出窗口了吗」的旁证）。
#[cfg(windows)]
pub fn window_title_for_pid(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::{BOOL, HWND, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };

    struct Ctx {
        pid: u32,
        best: Option<(HWND, i32)>,
    }

    unsafe extern "system" fn cb(hwnd: HWND, lparam: isize) -> BOOL {
        let ctx = &mut *(lparam as *mut Ctx);
        let mut win_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut win_pid);
        if win_pid != ctx.pid || IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut rect: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return 1;
        }
        let area = (rect.right - rect.left).max(0) * (rect.bottom - rect.top).max(0);
        if ctx.best.map_or(true, |(_, a)| area > a) {
            ctx.best = Some((hwnd, area));
        }
        1
    }

    unsafe {
        let mut ctx = Ctx { pid, best: None };
        EnumWindows(Some(cb), &mut ctx as *mut Ctx as isize);
        let (hwnd, _) = ctx.best?;
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if n <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&buf[..n as usize]).trim().to_string();
        if title.is_empty() {
            None
        } else {
            Some(title)
        }
    }
}

#[cfg(not(windows))]
pub fn window_title_for_pid(_pid: u32) -> Option<String> {
    None
}

/// probe_artifact(path, timeoutMs?, launcher?) -> SmokeVerdict
///
/// 复用 run_exe_probe（deepProbe=true，超时前抓一次窗口像素与标题），
/// 再由 `judge` 收敛成统一结论。启动/探针异常直接作为 Err 返回给调用方。
#[tauri::command]
pub async fn probe_artifact(
    path: String,
    timeout_ms: Option<u64>,
    launcher: Option<bool>,
) -> Result<SmokeVerdict, AppError> {
    let launcher = launcher.unwrap_or(false);
    let r = crate::commands::build::run_exe_probe(
        path,
        timeout_ms,
        None,
        Some(true),
        Some(launcher),
    )
    .await?;
    let blank_window = r
        .pixels
        .as_ref()
        .map(|p| p.found && p.is_blank)
        .unwrap_or(false);
    Ok(judge(&SmokeFacts {
        launcher,
        exit_code: r.exit_code,
        timed_out: r.timed_out,
        instant_exit: r.instant_exit,
        alive_ms: r.duration_ms,
        window_title: r.window_title.as_deref(),
        blank_window,
        stderr: &r.stderr,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts<'a>() -> SmokeFacts<'a> {
        SmokeFacts {
            launcher: false,
            exit_code: Some(0),
            timed_out: false,
            instant_exit: false,
            alive_ms: 1200,
            window_title: None,
            blank_window: false,
            stderr: "",
        }
    }

    #[test]
    fn zero_exit_normal_run_is_ok() {
        let v = judge(&facts());
        assert!(v.ok, "{}", v.reason);
        assert_eq!(v.exit_code, Some(0));
        assert_eq!(v.alive_ms, 1200);
    }

    #[test]
    fn non_zero_exit_fails_with_tail() {
        let mut f = facts();
        f.exit_code = Some(3);
        f.stderr = "Assertion failed: x != null";
        let v = judge(&f);
        assert!(!v.ok);
        assert!(v.reason.contains("退出码 3"));
        assert!(v.reason.contains("Assertion failed"));
    }

    #[test]
    fn instant_exit_fails() {
        let mut f = facts();
        f.instant_exit = true;
        f.alive_ms = 120;
        assert!(!judge(&f).ok);
    }

    #[test]
    fn launcher_instant_exit_is_ok() {
        let mut f = facts();
        f.launcher = true;
        f.instant_exit = true;
        f.alive_ms = 80;
        let v = judge(&f);
        assert!(v.ok, "{}", v.reason);
        assert!(v.reason.contains("浏览器"));
    }

    #[test]
    fn timed_out_with_window_title_is_ok_and_reports_title() {
        let mut f = facts();
        f.exit_code = None;
        f.timed_out = true;
        f.alive_ms = 3000;
        f.window_title = Some("贪吃蛇");
        let v = judge(&f);
        assert!(v.ok, "{}", v.reason);
        assert_eq!(v.window_title.as_deref(), Some("贪吃蛇"));
        assert!(v.reason.contains("窗口「贪吃蛇」"));
    }

    #[test]
    fn timed_out_blank_window_fails() {
        let mut f = facts();
        f.exit_code = None;
        f.timed_out = true;
        f.blank_window = true;
        let v = judge(&f);
        assert!(!v.ok);
        assert!(v.reason.contains("空白"));
    }

    #[test]
    fn killed_without_exit_code_fails() {
        let mut f = facts();
        f.exit_code = None;
        f.timed_out = false;
        let v = judge(&f);
        assert!(!v.ok);
        assert!(v.reason.contains("未返回退出码"));
    }

    /// G07 真机验收（需真实可驻留 exe，默认 ignore，手动 `cargo test g07_probe_real -- --ignored`）。
    ///
    /// 用 `C:\Windows\System32\mspaint.exe`（Windows 自带画图，GUI 驻留、启动后窗口不空白）
    /// 跑一次 probe_artifact，验证「产物可启动」结论——即差距清单 G07 的验收口径。
    /// 缺 mspaint.exe（极简/Server 版）时跳过，不误报失败。
    #[test]
    #[ignore = "requires-local-ui: 需要本机真实产物可启动（缺 mspaint 的环境自动跳过）"]
    fn g07_probe_real_artifact_startable() {
        let exe = std::path::Path::new(r"C:\Windows\System32\mspaint.exe");
        if !exe.is_file() {
            eprintln!("skip: 本机无 mspaint.exe（极简系统），G07 真机验收跳过");
            return;
        }
        let verdict = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(probe_artifact(exe.display().to_string(), Some(4000), Some(false)))
            .expect("probe_artifact 应成功返回裁决");
        // 画图是 GUI 驻留程序：4s 内不退出 → 判「可启动」。
        assert!(verdict.ok, "mspaint 应判为可启动，实际：{}", verdict.reason);
        assert!(verdict.reason.contains("可启动"), "结论应含「可启动」：{}", verdict.reason);
    }
}
