//! 终止任务（用户点「🛑 终止任务」）：立刻杀掉本平台派生的编译/桥接子进程。
//!
//! 为什么不能只靠协作式取消：`g++` 走的是阻塞式 `Command::output()`，
//! `AtomicBool` 取消标志要等一次编译结束才会被读到；用户在网页 AI 卡住、
//! 多轮打回空转时点终止，必须当轮就停手（真机 11-20 实测：中止判定后
//! RPA 仍在抓、编译进程仍活着）。
//!
//! 安全边界（避免"终止任务"变成"误杀别人"）：
//! - 只沿「本进程的子进程链」匹配（ProcessId → ParentProcessId 逐层展开），
//!   不做全局进程名扫描，绝不碰用户其它程序的 node / python；
//! - 只强杀编译器与桥接白名单（g++ / cc1plus / as / ld / node / python / pyinstaller /
//!   cargo / rustc / windres / makensis）；`dist/` 里用户可能正在看的产物 exe 不在白名单，
//!   不会被一并打死。
//!
//! 实现方式：用一次 `Get-CimInstance Win32_Process` 拿全量父子关系（零新增依赖），
//! 在 PowerShell 内完成 BFS 与强杀，Rust 只解析 `K|pid|name` / `S|pid|name` 两段结果。

use crate::error::AppError;

#[derive(serde::Serialize, Debug, Default)]
pub struct AbortReport {
    /// 被强制结束的进程，格式 `"pid:名称"`
    pub killed: Vec<String>,
    /// 在子进程链里但不在白名单、故意放过的进程，格式 `"pid:名称"`
    pub skipped: Vec<String>,
}

#[tauri::command]
pub async fn abort_task() -> Result<AbortReport, AppError> {
    let root_pid = std::process::id();
    tokio::task::spawn_blocking(move || abort_descendants_blocking(root_pid))
        .await
        .map_err(|e| AppError::internal().with_detail(format!("终止任务线程异常：{e}")))
}

/// PowerShell 脚本：以平台自身 PID 为根，BFS 出所有后代，对白名单内进程 Stop-Process。
/// 占位符 `__ROOT_PID__` 用 replace 注入（脚本里全是 `{}`，不能用 format!）。
const ABORT_SCRIPT: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
$root = __ROOT_PID__
$all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
if ($all.Count -eq 0) { exit 2 }
$set = @($root)
for ($i = 0; $i -lt 8; $i++) {
  $new = @()
  foreach ($p in $all) {
    $par = [int]$p.ParentProcessId
    $me = [int]$p.ProcessId
    if (($set -contains $par) -and ($set -notcontains $me)) { $new += $me }
  }
  if ($new.Count -eq 0) { break }
  $set += $new
}
$pat = '^(g\+\+|gcc|cc1plus|as|ld|collect2|node|python|pythonw|pyinstaller|cargo|rustc|windres|makensis)\.exe$'
foreach ($p in $all) {
  $me = [int]$p.ProcessId
  if ($me -eq $root) { continue }
  if ($set -notcontains $me) { continue }
  if ($p.Name -match $pat) {
    Stop-Process -Id $me -Force -ErrorAction SilentlyContinue
    Write-Output ("K|" + $me + "|" + $p.Name)
  } else {
    Write-Output ("S|" + $me + "|" + $p.Name)
  }
}
exit 0
"#;

fn abort_descendants_blocking(root_pid: u32) -> AbortReport {
    let script = ABORT_SCRIPT.replace("__ROOT_PID__", &root_pid.to_string());
    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &script,
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output();
    let mut report = AbortReport::default();
    let Ok(o) = out else {
        return report; // 枚举失败（极少数环境无 CIM）：不阻断前端收尾，返回空报告
    };
    for line in String::from_utf8_lossy(&o.stdout).lines() {
        let mut it = line.trim().split('|');
        let (kind, pid, name) = (it.next(), it.next(), it.next());
        if let (Some(kind), Some(pid), Some(name)) = (kind, pid, name) {
            let item = format!("{pid}:{name}");
            match kind {
                "K" => report.killed.push(item),
                "S" => report.skipped.push(item),
                _ => {}
            }
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 脚本必须能注入 PID，且白名单不含产物 exe / WebView2（否则会把用户正在看的程序打死）。
    #[test]
    fn abort_script_placeholder_and_whitelist_safety() {
        let script = ABORT_SCRIPT.replace("__ROOT_PID__", "12345");
        assert!(script.contains("$root = 12345"));
        assert!(!script.contains("__ROOT_PID__"), "占位符必须被替换干净");
        assert!(!ABORT_SCRIPT.contains("msedgewebview2"));
        assert!(!ABORT_SCRIPT.contains("|exe$"));
        // 白名单必须含编译器与桥接，且必须含 node（网页桥接）
        for need in ["g\\+\\+", "cc1plus", "node", "python", "rustc"] {
            assert!(ABORT_SCRIPT.contains(need), "白名单缺少 {need}");
        }
    }

    /// 自带 PID 跑一次真实枚举：报告里每条命中项都必须在工具链白名单内，
    /// 且绝不能出现主程序/产物 exe（这是"终止任务"最致命的反向失误）。
    /// 不断言"必须为空"：cargo test 全量并行时同进程会派生真实 g++/node，
    /// 断言空集合属环境耦合（P-9），会把如实反映的进程链当成失败。
    #[test]
    fn abort_report_only_kills_whitelisted_toolchain() {
        // 这条用例会真的按白名单杀本进程派生的 g++/cc1plus/rustc。
        // 默认并行 cargo test 下它会把其它用例正在跑的真实 g++ 打死（表现为
        // 「g++ 失败但 stderr 为空、退出码 -1」），所以必须与真工具链用例串行。
        let _guard = crate::test_guard::toolchain();
        // 白名单里含 `node.exe`：并行跑时会把 connectors / plugin_runtime 正在用的
        // node 子进程一并强杀（表现为「适配器提前退出，stderr 为空」）。先拿 node 锁。
        let _node = crate::test_guard::node();
        let r = abort_descendants_blocking(std::process::id());
        let allowed = [
            "g++",
            "gcc",
            "cc1plus",
            "as",
            "ld",
            "collect2",
            "node",
            "python",
            "pythonw",
            "pyinstaller",
            "cargo",
            "rustc",
            "windres",
            "makensis",
        ];
        for item in &r.killed {
            let name = item.split(':').nth(1).unwrap_or("").to_ascii_lowercase();
            let base = name.trim_end_matches(".exe");
            assert!(allowed.contains(&base), "强杀了白名单之外的进程：{item}");
            assert!(
                !base.contains("web-to-exe") && !base.contains("webtoexe"),
                "强杀了主程序/产物，属重大反向失误：{item}"
            );
        }
    }
}
