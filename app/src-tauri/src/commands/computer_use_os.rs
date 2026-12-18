//! commands/computer_use_os.rs — P0 OS 级工具：进程 / 注册表 / 剪贴板。
//!
//! 安全模型（与 computer_use.rs 一致）：
//! - 只读（ps_list / reg_read / clipboard_read）不审批，直接执行；
//! - 写操作（ps_kill / reg_write / clipboard_write）走 security::gate 审批：
//!   Rust 先注册 PendingOp + emit `security://approval`，用户点【允许】返回一次性
//!   Token 后才真正执行。
//!
//! 平台：Windows（windows-sys 0.59，CreateToolhelp32Snapshot / RegOpenKeyExW /
//! OpenClipboard）。非 Windows 平台编译通过、运行时报 UNSUPPORTED（与现有
//! computer_use.rs 约定一致，主脑只在 Windows 目标机调用）。

use crate::error::AppError;
use crate::security::gate;
use serde::Serialize;
use std::time::Duration;

// ---------------------------------------------------------------------------
// 结果结构
// ---------------------------------------------------------------------------

/// 单条进程记录（ToolHelp32 快照，纯数字 + 可宽字符字符串，零堆分配）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub threads: u32,
    pub memory: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsListResult {
    pub ok: bool,
    pub count: usize,
    pub items: Vec<ProcessInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PsKillResult {
    pub ok: bool,
    pub pid: u32,
    pub name: Option<String>,
    pub killed: bool,
}

/// 注册表值条目（只读）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegValueEntry {
    pub name: String,
    pub r#type: u32,
    /// REG_SZ/DWORD/QWORD 的字符串化表示，便于前端直接展示
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegReadResult {
    pub ok: bool,
    pub path: String,
    pub values: Vec<RegValueEntry>,
}

/// 已安装软件命中条目（注册表 Uninstall 键，只读、不审批）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareMatch {
    /// 显示名（DisplayName），如 "CorelDRAW Graphics Suite"
    pub display_name: String,
    /// 版本（DisplayVersion），可能为空
    pub display_version: String,
    /// 安装位置（InstallLocation），可能为空
    pub install_location: String,
    /// 发布者（Publisher），可能为空
    pub publisher: String,
    /// 注册表卸载子键名（uninstall key 的 GUID/名）
    pub uninstall_key: String,
}

/// 查已安装软件结果：按 DisplayName / InstallLocation / 子键名 模糊匹配（大小写不敏感）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareFindResult {
    pub found: bool,
    pub matches: Vec<SoftwareMatch>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegWriteResult {
    pub ok: bool,
    pub path: String,
    pub value: String,
    pub written: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardResult {
    pub ok: bool,
    pub chars: usize,
    /// 读操作时返回剪贴板文本（截断到 100KB，防内存爆）
    pub text: Option<String>,
}

const CLIPBOARD_MAX_CHARS: usize = 100_000;

// ---------------------------------------------------------------------------
// 段 1：进程工具（CreateToolhelp32Snapshot + OpenProcess/TerminateProcess）
// ---------------------------------------------------------------------------

/// 宽字符缓冲 → String（按首个 NUL 截断）
#[cfg(windows)]
fn wide_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// 纯执行：枚举进程快照（无审批，供 ps_list 调用，也供单测隔离）
#[cfg(windows)]
fn exec_ps_list() -> Result<Vec<ProcessInfo>, AppError> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    };

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == -1isize as _ {
        return Err(AppError::new(
            "PS_SNAP_FAILED",
            "CreateToolhelp32Snapshot 失败",
        ));
    }

    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

    let mut items: Vec<ProcessInfo> = Vec::new();
    let mut first = unsafe { Process32FirstW(snapshot, &mut entry) != 0 };

    while first {
        // 读内存需要 OpenProcess（可能失败：系统进程 / 权限不足 → 记 0）
        let mut mem_kb: usize = 0;
        let h = unsafe {
            OpenProcess(
                PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                0,
                entry.th32ProcessID,
            )
        };
        if !h.is_null() {
            use windows_sys::Win32::System::ProcessStatus::{
                GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
            };
            let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
            counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            if unsafe {
                GetProcessMemoryInfo(
                    h,
                    &mut counters,
                    std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                )
            } != 0
            {
                mem_kb = counters.WorkingSetSize as usize / 1024;
            }
            unsafe {
                use windows_sys::Win32::Foundation::CloseHandle;
                CloseHandle(h);
            }
        }

        items.push(ProcessInfo {
            pid: entry.th32ProcessID,
            ppid: entry.th32ParentProcessID,
            name: wide_to_string(&entry.szExeFile),
            threads: entry.cntThreads,
            memory: mem_kb,
        });
        first = unsafe { Process32NextW(snapshot, &mut entry) != 0 };
    }

    // 关闭快照句柄
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        CloseHandle(snapshot);
    }

    Ok(items)
}

/// 非 Windows：报 UNSUPPORTED（编译通过、运行时报错）
#[cfg(not(windows))]
fn exec_ps_list() -> Result<Vec<ProcessInfo>, AppError> {
    Err(AppError::new(
        "PS_UNSUPPORTED",
        "非 Windows 平台暂不支持进程枚举",
    ))
}

/// 读进程镜像完整路径（QueryFullProcessImageNameW）；失败返回 None。
#[cfg(windows)]
fn query_process_image_name(h: *mut core::ffi::c_void) -> Option<String> {
    use windows_sys::Win32::System::Threading::QueryFullProcessImageNameW;
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) };
    if ok != 0 {
        Some(String::from_utf16_lossy(&buf[..(len as usize)]))
    } else {
        None
    }
}

/// 纯执行：终止进程（无审批，供 ps_kill 调用；审批在命令层做）
/// `expected_name`：审批时用户看到的镜像名。终止前先读当前镜像名比对，
/// 防 TOCTOU——PID 在「列表 → 审批 → 执行」间隙被系统复用于别的进程时，绝不误杀。
#[cfg(windows)]
fn exec_ps_kill(pid: u32, expected_name: Option<&str>) -> Result<PsKillResult, AppError> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    // 同时要 QUERY（读镜像名）+ TERMINATE（杀），任一不可得则打不开
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid) };
    if h.is_null() {
        // 进程可能已不存在 / 权限不足
        let _code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Ok(PsKillResult {
            ok: false,
            pid,
            name: None,
            killed: false,
        });
    }
    let actual_name = query_process_image_name(h);
    // 结果回填真实镜像名（原实现恒 None，用户看不到杀了什么）
    let name_for_result = actual_name.clone();
    if let Some(exp) = expected_name {
        // 取镜像文件名（去掉目录前缀）比较；返回 owned String 避免闭包生命周期纠缠
        let base_name = |p: &str| {
            std::path::Path::new(p)
                .file_name()
                .map(|f| f.to_string_lossy().into_owned())
        };
        let actual_base = actual_name.as_deref().and_then(base_name);
        let exp_base = base_name(exp);
        let matches = match (&actual_base, &exp_base) {
            (Some(a), Some(e)) => a.eq_ignore_ascii_case(e),
            _ => false,
        };
        if !matches {
            unsafe { CloseHandle(h) };
            return Err(AppError::new(
                "PS_NAME_MISMATCH",
                format!(
                    "进程 PID={pid} 镜像名与审批时不一致（期望 {exp}，实际 {}），已拒绝终止",
                    actual_name.as_deref().unwrap_or("未知")
                ),
            ));
        }
    }
    let ret = unsafe { TerminateProcess(h, 0) };
    unsafe { CloseHandle(h) };
    Ok(PsKillResult {
        ok: ret != 0,
        pid,
        name: name_for_result,
        killed: ret != 0,
    })
}

#[cfg(not(windows))]
fn exec_ps_kill(pid: u32, _expected_name: Option<&str>) -> Result<PsKillResult, AppError> {
    let _ = pid;
    Err(AppError::new(
        "PS_KILL_UNSUPPORTED",
        "非 Windows 平台暂不支持进程终止",
    ))
}

// Tauri 命令层：ps_list（只读，不审批）
#[tauri::command]
pub async fn ps_list() -> Result<PsListResult, AppError> {
    let items = exec_ps_list()?;
    let count = items.len();
    Ok(PsListResult {
        ok: true,
        count,
        items,
    })
}

// Tauri 命令层：ps_kill（写操作，走审批网关）
#[tauri::command]
pub async fn ps_kill(app: tauri::AppHandle, pid: u32, name: Option<String>) -> Result<PsKillResult, AppError> {
    let desc = format!(
        "终止进程 PID={pid}{}",
        name.as_deref().map(|n| format!("（{n}）")).unwrap_or_default()
    );
    let (_op_id, rx) = gate::request_approval(&app, "ps_kill", &desc)?;
    let approved = tokio::time::timeout(Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    if !approved {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未终止进程"));
    }
    exec_ps_kill(pid, name.as_deref())
}

// ---------------------------------------------------------------------------
// 段 2：注册表工具（RegOpenKeyExW + RegEnumValueW / RegSetValueExW）
// ---------------------------------------------------------------------------

/// 注册表根键字符串 → HKEY 常量（纯函数，可单测）
#[cfg(windows)]
fn parse_hkey(root: &str) -> Option<*mut core::ffi::c_void> {
    use windows_sys::Win32::System::Registry::{
        HKEY_CLASSES_ROOT, HKEY_CURRENT_CONFIG, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS,
    };
    Some(match root.to_uppercase().as_str() {
        "HKLM" | "HKEY_LOCAL_MACHINE" => HKEY_LOCAL_MACHINE as *mut core::ffi::c_void,
        "HKCU" | "HKEY_CURRENT_USER" => HKEY_CURRENT_USER as *mut core::ffi::c_void,
        "HKCR" | "HKEY_CLASSES_ROOT" => HKEY_CLASSES_ROOT as *mut core::ffi::c_void,
        "HKU" | "HKEY_USERS" => HKEY_USERS as *mut core::ffi::c_void,
        "HKCC" | "HKEY_CURRENT_CONFIG" => HKEY_CURRENT_CONFIG as *mut core::ffi::c_void,
        _ => return None,
    })
}

/// 枚举指定注册表子键的所有值（只读，不审批）
#[cfg(windows)]
fn exec_reg_read(path: &str) -> Result<RegReadResult, AppError> {
    use windows_sys::Win32::Foundation::ERROR_MORE_DATA;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumValueW, RegOpenKeyExW, KEY_READ,
    };

    let (root, subkey) = split_reg_path(path)?;
    let hkey = parse_hkey(&root)
        .ok_or_else(|| AppError::new("REG_BAD_ROOT", format!("未知注册表根键：{root}")))?;

    let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey_handle: *mut core::ffi::c_void = core::ptr::null_mut();
    let ret = unsafe { RegOpenKeyExW(hkey, subkey_wide.as_ptr(), 0, KEY_READ, &mut hkey_handle) };
    if ret != 0 {
        return Err(AppError::new(
            "REG_OPEN_FAILED",
            format!("打开注册表键失败（L{ret}）：{path}"),
        ));
    }

    let mut values: Vec<RegValueEntry> = Vec::new();
    for _i in 0..512 {
        let mut name_buf = [0u16; 256];
        let mut data_buf = [0u8; 64 * 1024];
        let mut name_len = name_buf.len() as u32;
        let mut data_len = data_buf.len() as u32;
        let mut value_type: u32 = 0;

        let r = unsafe {
            RegEnumValueW(
                hkey_handle,
                _i,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                &mut value_type,
                data_buf.as_mut_ptr() as *mut _,
                &mut data_len,
            )
        };
        if r != 0 {
            // ERROR_MORE_DATA(234) ≠ 结束：本条值数据超过 64KB 缓冲，被跳过，
            // 但后面还有更多值（含 DisplayName）。按索引继续枚举下一条，绝不 break——
            // 否则从第一个超长值起全部丢失（真机：DisplayName 整列消失却无任何报错）。
            if r == ERROR_MORE_DATA {
                continue;
            }
            break; // ERROR_NO_MORE_ITEMS(259) 或其它错误：终止枚举
        }
        let name = wide_to_string(&name_buf[..(name_len as usize)]);
        let value = format_value_by_type(value_type, &data_buf[..(data_len as usize)]);
        values.push(RegValueEntry {
            name,
            r#type: value_type,
            value,
        });
    }

    unsafe {
        RegCloseKey(hkey_handle);
    }

    Ok(RegReadResult {
        ok: true,
        path: path.to_string(),
        values,
    })
}

/// 非 Windows：报 UNSUPPORTED
#[cfg(not(windows))]
fn exec_reg_read(path: &str) -> Result<RegReadResult, AppError> {
    let _ = path;
    Err(AppError::new(
        "REG_UNSUPPORTED",
        "非 Windows 平台暂不支持注册表读取",
    ))
}

/// 枚举注册表键的子键名（只读，不审批）；键不存在返回空（不是错误）。
#[cfg(windows)]
fn enum_reg_subkeys(root: &str) -> Result<Vec<String>, AppError> {
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, KEY_READ};

    let (root_part, subkey) = split_reg_path(root)?;
    let hkey = parse_hkey(&root_part)
        .ok_or_else(|| AppError::new("REG_BAD_ROOT", format!("未知注册表根键：{root_part}")))?;
    let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey_handle: *mut core::ffi::c_void = core::ptr::null_mut();
    let ret = unsafe { RegOpenKeyExW(hkey, subkey_wide.as_ptr(), 0, KEY_READ, &mut hkey_handle) };
    if ret != 0 {
        return Ok(Vec::new()); // 键不存在 → 空（不是错误）
    }
    let mut keys: Vec<String> = Vec::new();
    for i in 0..1024u32 {
        let mut name_buf = [0u16; 256];
        let mut name_len = name_buf.len() as u32;
        let r = unsafe {
            RegEnumKeyExW(
                hkey_handle,
                i,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if r != 0 {
            break;
        }
        if name_len > 0 {
            keys.push(wide_to_string(&name_buf[..(name_len as usize)]));
        }
    }
    unsafe { RegCloseKey(hkey_handle); }
    Ok(keys)
}

#[cfg(not(windows))]
fn enum_reg_subkeys(_root: &str) -> Result<Vec<String>, AppError> {
    Ok(Vec::new())
}

/// 命中判定（纯函数，可单测）：DisplayName / InstallLocation / 卸载子键名 任一包含 needle（大小写不敏感）。
/// 支持缩写近似（子序列）：cdr → CorelDRAW（c-o-r-e-l-d-r-a-w 里 c、d、r 按序出现）。
fn software_entry_hits(display: &str, location: &str, key: &str, needle: &str) -> bool {
    let n = needle.trim().to_lowercase();
    if n.is_empty() {
        return false;
    }
    let hay = format!("{display} {location} {key}").to_lowercase();
    if hay.contains(&n) {
        return true;
    }
    // 缩写近似：仅当 needle 无空格且较短（字母数字缩写），按序匹配 display/安装路径的紧凑小写。
    // 避免把长句（含空格）误当成缩写序列。
    if n.len() <= 8 && !n.chars().any(char::is_whitespace) {
        let compact: String = display
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_lowercase();
        if is_subsequence(&n, &compact) {
            return true;
        }
        let loc_compact: String = location
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_lowercase();
        if is_subsequence(&n, &loc_compact) {
            return true;
        }
    }
    false
}

/// needle 的每个字符是否按序出现在 hay 中（子序列判定；空 needle 恒真）。
fn is_subsequence(needle: &str, hay: &str) -> bool {
    let mut it = hay.chars();
    for nc in needle.chars() {
        if !it.by_ref().any(|hc| hc == nc) {
            return false;
        }
    }
    true
}

/// 查系统是否已安装指定软件（注册表 Uninstall 键遍历，只读、不审批）。
/// 「操作桌面软件」任务的可靠第一步：确认目标软件在不在、装在哪、什么版本。
#[tauri::command]
pub async fn software_find(name: String) -> Result<SoftwareFindResult, AppError> {
    exec_software_find(&name)
}

#[cfg(windows)]
fn exec_software_find(name: &str) -> Result<SoftwareFindResult, AppError> {
    let needle = name.trim().to_lowercase();
    if needle.is_empty() {
        return Err(AppError::new("BAD_ARGS", "software_find 需要软件名（如 CorelDRAW / Godot）"));
    }
    let roots = [
        r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    ];
    let mut matches: Vec<SoftwareMatch> = Vec::new();
    let mut seen: Vec<(String, String)> = Vec::new();
    for root in roots {
        let Ok(subkeys) = enum_reg_subkeys(root) else { continue };
        for sk in subkeys {
            let full = format!("{root}\\{sk}");
            let Ok(v) = exec_reg_read(&full) else { continue };
            let get = |k: &str| -> String {
                v.values
                    .iter()
                    .find(|x| x.name.eq_ignore_ascii_case(k))
                    .map(|x| x.value.clone())
                    .unwrap_or_default()
            };
            let display = get("DisplayName");
            let version = get("DisplayVersion");
            let location = get("InstallLocation");
            let publisher = get("Publisher");
            if software_entry_hits(&display, &location, &sk, &needle) {
                let dedup = (display.clone(), location.clone());
                if !seen.contains(&dedup) {
                    seen.push(dedup);
                    matches.push(SoftwareMatch {
                        display_name: display,
                        display_version: version,
                        install_location: location,
                        publisher,
                        uninstall_key: sk,
                    });
                }
                if matches.len() >= 20 {
                    break;
                }
            }
        }
    }
    Ok(SoftwareFindResult {
        found: !matches.is_empty(),
        matches,
    })
}

#[cfg(not(windows))]
fn exec_software_find(_name: &str) -> Result<SoftwareFindResult, AppError> {
    Err(AppError::new("REG_UNSUPPORTED", "非 Windows 平台暂不支持软件安装查询"))
}

/// 枚举本机所有已安装软件（注册表 Uninstall 键遍历，只读、不审批）。
/// 「一键列出已装软件」：用户勾选哪些，桌面链 agent 就能操作哪些。
/// query 为空返回全部（截断到 limit，默认 300，上限 500）；非空走 software_find 模糊匹配语义。
#[tauri::command]
pub async fn software_list(
    query: Option<String>,
    limit: Option<u32>,
) -> Result<SoftwareFindResult, AppError> {
    exec_software_list(query.as_deref().unwrap_or(""), limit.unwrap_or(300))
}

#[cfg(windows)]
fn exec_software_list(query: &str, limit: u32) -> Result<SoftwareFindResult, AppError> {
    let needle = query.trim().to_lowercase();
    let limit = limit.clamp(1, 500) as usize;
    let roots = [
        r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    ];
    let mut matches: Vec<SoftwareMatch> = Vec::new();
    let mut seen: Vec<(String, String)> = Vec::new();
    for root in roots {
        let Ok(subkeys) = enum_reg_subkeys(root) else { continue };
        for sk in subkeys {
            let full = format!("{root}\\{sk}");
            let Ok(v) = exec_reg_read(&full) else { continue };
            let get = |k: &str| -> String {
                v.values
                    .iter()
                    .find(|x| x.name.eq_ignore_ascii_case(k))
                    .map(|x| x.value.clone())
                    .unwrap_or_default()
            };
            let display = get("DisplayName");
            let version = get("DisplayVersion");
            let location = get("InstallLocation");
            let publisher = get("Publisher");
            // 空 query = 列出全部；非空 = 复用模糊匹配语义
            let hit = if needle.is_empty() {
                !display.trim().is_empty() || !location.trim().is_empty()
            } else {
                software_entry_hits(&display, &location, &sk, &needle)
            };
            if !hit {
                continue;
            }
            let dedup = (display.clone(), location.clone());
            if !seen.contains(&dedup) {
                seen.push(dedup);
                matches.push(SoftwareMatch {
                    display_name: display,
                    display_version: version,
                    install_location: location,
                    publisher,
                    uninstall_key: sk,
                });
            }
            if matches.len() >= limit {
                break;
            }
        }
    }
    // 有显示名的优先，按显示名排序（中文按码位，稳定可读）
    matches.sort_by(|a, b| a.display_name.cmp(&b.display_name));
    Ok(SoftwareFindResult {
        found: !matches.is_empty(),
        matches,
    })
}

#[cfg(not(windows))]
fn exec_software_list(_query: &str, _limit: u32) -> Result<SoftwareFindResult, AppError> {
    Err(AppError::new("REG_UNSUPPORTED", "非 Windows 平台暂不支持软件安装查询"))
}

// ---------------------------------------------------------------------------
// 用户已知目录列举（素材定位）：Desktop / Pictures / Documents / Downloads
// 只读、不审批、白名单限定（不是「完全允许」）——「操作桌面软件找素材」的可靠通道。
// 素材在桌面/图片库/下载里时，用它定位，不受项目根沙箱限制（真机 12-11：
// list_dir 拒 Desktop 导致素材定位失败、桌面操作中止）。
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserDirEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserDirResult {
    pub dir: String,
    pub path: String,
    pub entries: Vec<UserDirEntry>,
    pub truncated: bool,
}

/// 用户已知目录白名单（映射到 dirs crate 的目录，安全，不受项目根沙箱限制）。
pub fn known_user_dir(kind: &str) -> Option<(String, std::path::PathBuf)> {
    let k = kind.trim().to_lowercase();
    let (label, p) = match k.as_str() {
        "desktop" | "桌面" => ("Desktop", dirs::desktop_dir()?),
        "pictures" | "图片" => ("Pictures", dirs::picture_dir()?),
        "documents" | "文档" => ("Documents", dirs::document_dir()?),
        "downloads" | "下载" => ("Downloads", dirs::download_dir()?),
        _ => return None,
    };
    Some((label.to_string(), p))
}

/// 列已知用户目录一层条目；pattern 按文件名包含过滤（大小写不敏感）；limit 提前截断。
fn exec_list_user_dir(kind: &str, pattern: Option<&str>, limit: usize) -> Result<UserDirResult, AppError> {
    let Some((label, base)) = known_user_dir(kind) else {
        return Err(AppError::new(
            "BAD_ARGS",
            format!("未知用户目录「{kind}」，可选：Desktop / Pictures / Documents / Downloads"),
        ));
    };
    let needle = pattern.unwrap_or("").trim().to_lowercase();
    let mut entries: Vec<UserDirEntry> = Vec::new();
    let mut truncated = false;
    if let Ok(rd) = std::fs::read_dir(&base) {
        for e in rd.flatten() {
            let Ok(md) = e.metadata() else { continue };
            let name = e.file_name().to_string_lossy().to_string();
            if !needle.is_empty() && !name.to_lowercase().contains(&needle) {
                continue;
            }
            entries.push(UserDirEntry {
                name,
                path: e.path().to_string_lossy().to_string(),
                size: if md.is_file() { md.len() } else { 0 },
                is_dir: md.is_dir(),
            });
            if entries.len() >= limit {
                truncated = true;
                break;
            }
        }
    }
    // 目录优先，再按名称排序（稳定、可预期）
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(UserDirResult {
        dir: label,
        path: base.to_string_lossy().to_string(),
        entries,
        truncated,
    })
}

/// 查用户已知目录（Desktop/Pictures/Documents/Downloads）文件列表——素材定位用。
#[tauri::command]
pub async fn list_user_dir(
    dir: Option<String>,
    pattern: Option<String>,
    limit: Option<usize>,
) -> Result<UserDirResult, AppError> {
    exec_list_user_dir(
        dir.as_deref().unwrap_or("Desktop"),
        pattern.as_deref(),
        limit.unwrap_or(200).min(1000),
    )
}

/// 写单个注册表字符串值（走审批）
#[cfg(windows)]
fn exec_reg_write(path: &str, value_name: &str, value: &str) -> Result<RegWriteResult, AppError> {
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegSetValueExW, KEY_WRITE, REG_SZ};

    let (root, subkey) = split_reg_path(path)?;
    let hkey = parse_hkey(&root)
        .ok_or_else(|| AppError::new("REG_BAD_ROOT", format!("未知注册表根键：{root}")))?;

    // subkey：路径本身（若为空则根键）
    let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let name_wide: Vec<u16> = value_name
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // REG_SZ 的 cbData 必须含终止 NUL（MSDN）：否则下游按宽字符串读会越界，
    // 或写出的不是合法 REG_SZ（真机：写入后读回乱码/截断）。
    let data_wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let data_bytes = data_wide.len() * std::mem::size_of::<u16>();

    let mut hkey_handle: *mut core::ffi::c_void = core::ptr::null_mut();
    let open_ret = unsafe {
        windows_sys::Win32::System::Registry::RegOpenKeyExW(
            hkey,
            subkey_wide.as_ptr(),
            0,
            KEY_WRITE,
            &mut hkey_handle,
        )
    };
    if open_ret != 0 {
        // 子键不存在 → 尝试创建
        use windows_sys::Win32::System::Registry::RegCreateKeyExW;
        let mut disposition: u32 = 0;
        let create_ret = unsafe {
            RegCreateKeyExW(
                hkey,
                subkey_wide.as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_WRITE,
                std::ptr::null(),
                &mut hkey_handle,
                &mut disposition,
            )
        };
        if create_ret != 0 {
            return Err(AppError::new(
                "REG_CREATE_FAILED",
                format!("创建注册表键失败（L{create_ret}）：{path}"),
            ));
        }
    }

    let write_ret = unsafe {
        RegSetValueExW(
            hkey_handle,
            name_wide.as_ptr(),
            0,
            REG_SZ,
            data_wide.as_ptr() as *const _,
            data_bytes as u32,
        )
    };
    unsafe {
        RegCloseKey(hkey_handle);
    }

    if write_ret != 0 {
        return Err(AppError::new(
            "REG_WRITE_FAILED",
            format!("写入注册表值失败（L{write_ret}）：{path}\\{value_name}"),
        ));
    }

    Ok(RegWriteResult {
        ok: true,
        path: path.to_string(),
        value: value_name.to_string(),
        written: true,
    })
}

#[cfg(not(windows))]
fn exec_reg_write(path: &str, value_name: &str, value: &str) -> Result<RegWriteResult, AppError> {
    let _ = (path, value_name, value);
    Err(AppError::new(
        "REG_WRITE_UNSUPPORTED",
        "非 Windows 平台暂不支持注册表写入",
    ))
}

/// 把路径拆成（根键, 子键）：`HKCU\Software\Microsoft` → (`HKCU`, `Software\Microsoft`)
fn split_reg_path(path: &str) -> Result<(String, &str), AppError> {
    let path = path.trim();
    if path.is_empty() {
        return Err(AppError::new("REG_BAD_PATH", "注册表路径不能为空"));
    }
    if !path.contains('\\') {
        // 只有根键，子键为空
        return Ok((path.to_string(), ""));
    }
    let idx = path.find('\\').unwrap();
    let root = path[..idx].to_string();
    let subkey = &path[idx + 1..];
    Ok((root, subkey))
}

/// 把注册表值按类型字符串化（REG_SZ / REG_DWORD / REG_QWORD / 其他）
fn format_value_by_type(rtype: u32, data: &[u8]) -> String {
    const REG_SZ: u32 = 1;
    const REG_DWORD: u32 = 4;
    const REG_QWORD: u32 = 11;
    const REG_MULTI_SZ: u32 = 7;
    match rtype {
        REG_SZ => {
            let wide: Vec<u16> = data
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .take_while(|&c| c != 0)
                .collect();
            String::from_utf16_lossy(&wide)
        }
        REG_DWORD => {
            if data.len() >= 4 {
                let v = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
                format!("0x{v:08X} ({v})")
            } else {
                format!("{data:?}")
            }
        }
        REG_QWORD => {
            if data.len() >= 8 {
                let v = u64::from_le_bytes([
                    data[0], data[1], data[2], data[3], data[4], data[5], data[6], data[7],
                ]);
                format!("0x{v:016X} ({v})")
            } else {
                format!("{data:?}")
            }
        }
        REG_MULTI_SZ => {
            let wide: Vec<u16> = data
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            String::from_utf16_lossy(&wide).replace('\0', " | ")
        }
        _ => format!("{data:?}"),
    }
}

// Tauri 命令层：reg_read（只读，不审批）
#[tauri::command]
pub async fn reg_read(path: String) -> Result<RegReadResult, AppError> {
    exec_reg_read(&path)
}

// Tauri 命令层：reg_write（写操作，走审批网关）
#[tauri::command]
pub async fn reg_write(
    app: tauri::AppHandle,
    path: String,
    value_name: String,
    value: String,
) -> Result<RegWriteResult, AppError> {
    let desc = format!("写入注册表 {path}\\{value_name} = \"{value}\"");
    let (_op_id, rx) = gate::request_approval(&app, "reg_write", &desc)?;
    let approved = tokio::time::timeout(Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    if !approved {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未写入注册表"));
    }
    exec_reg_write(&path, &value_name, &value)
}

// ---------------------------------------------------------------------------
// 段 3：剪贴板工具（clipboard-win 读 + windows-sys 写，与 computer_use.rs 一致）
// ---------------------------------------------------------------------------

/// 读系统剪贴板文本（只读，不审批；复用 clipboard-win crate 的重试逻辑）
fn exec_clipboard_read() -> Result<ClipboardResult, AppError> {
    use clipboard_win::{formats, get_clipboard};

    let text: String = get_clipboard(formats::Unicode).map_err(|_| {
        AppError::new(
            "CLIPBOARD_READ_FAILED",
            "读取剪贴板失败（可能被其他程序占用，请稍后重试）",
        )
    })?;

    let truncated: String = if text.chars().count() > CLIPBOARD_MAX_CHARS {
        text.chars().take(CLIPBOARD_MAX_CHARS).collect()
    } else {
        text.clone()
    };
    Ok(ClipboardResult {
        ok: true,
        chars: truncated.chars().count(),
        text: Some(truncated),
    })
}

/// 写系统剪贴板（走审批；windows-sys OpenClipboard/EmptyClipboard/SetClipboardData）
#[cfg(windows)]
fn exec_clipboard_write(text: &str) -> Result<ClipboardResult, AppError> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };

    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(AppError::new(
                "CLIPBOARD_OPEN_FAILED",
                "无法打开剪贴板（可能被其他进程占用）",
            ));
        }
        let result: Result<(), AppError> = (|| {
            if EmptyClipboard() == 0 {
                return Err(AppError::new(
                    "CLIPBOARD_EMPTY_FAILED",
                    "EmptyClipboard 失败",
                ));
            }
            let len = text.encode_utf16().count();
            let bytes = (len + 1) * 2;
            let h = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if h.is_null() {
                return Err(AppError::new("CLIPBOARD_MEM_FAILED", "GlobalAlloc 失败"));
            }
            let p = GlobalLock(h);
            if p.is_null() {
                return Err(AppError::new("CLIPBOARD_LOCK_FAILED", "GlobalLock 失败"));
            }
            let mut data: Vec<u8> = Vec::with_capacity(bytes);
            for u in text.encode_utf16() {
                data.extend_from_slice(&u.to_le_bytes());
            }
            data.extend_from_slice(&[0u8, 0u8]);
            std::ptr::copy_nonoverlapping(data.as_ptr(), p as *mut u8, data.len());
            GlobalUnlock(h);
            if SetClipboardData(13u32, h).is_null() {
                return Err(AppError::new(
                    "CLIPBOARD_SET_FAILED",
                    "SetClipboardData 失败",
                ));
            }
            Ok(())
        })();
        CloseClipboard();
        result?;
    }
    Ok(ClipboardResult {
        ok: true,
        chars: text.chars().count(),
        text: None,
    })
}

#[cfg(not(windows))]
fn exec_clipboard_write(text: &str) -> Result<ClipboardResult, AppError> {
    let _ = text;
    Err(AppError::new(
        "CLIPBOARD_WRITE_UNSUPPORTED",
        "非 Windows 平台暂不支持剪贴板写入",
    ))
}

// Tauri 命令层：clipboard_read（只读，不审批）
#[tauri::command]
pub async fn clipboard_read() -> Result<ClipboardResult, AppError> {
    exec_clipboard_read()
}

// Tauri 命令层：clipboard_write（写操作，走审批网关）
#[tauri::command]
pub async fn clipboard_write(
    app: tauri::AppHandle,
    text: String,
) -> Result<ClipboardResult, AppError> {
    let desc = format!("向剪贴板写入 {} 字符", text.chars().count());
    let (_op_id, rx) = gate::request_approval(&app, "clipboard_write", &desc)?;
    let approved = tokio::time::timeout(Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    if !approved {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未写入剪贴板"));
    }
    exec_clipboard_write(&text)
}

// ---------------------------------------------------------------------------
// 单测（纯函数可测，Win32 调用走 #[cfg(windows)]）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// 用户已知目录白名单：4 个标准目录在 Windows 真机都能解析；未知目录返回 None。
    #[cfg(windows)]
    #[test]
    fn list_user_dir_known_dirs_resolve() {
        for k in ["Desktop", "Pictures", "Documents", "Downloads"] {
            assert!(known_user_dir(k).is_some(), "known_user_dir({k}) 应解析到真实用户目录");
        }
        assert!(known_user_dir("nope").is_none(), "未知目录应返回 None");
    }

    /// 未知目录 → BAD_ARGS（给出可选目录提示），不让模型以为目录是空的。
    #[test]
    fn list_user_dir_bad_kind_errors() {
        let e = exec_list_user_dir("Nope", None, 10).unwrap_err();
        assert!(e.message.contains("未知用户目录"), "message={}", e.message);
        assert!(e.message.contains("Desktop"), "应提示可选目录：{}", e.message);
    }

    /// 真机冒烟（Windows 默认跑，不依赖特定内容）：Desktop 必须能列出（可为空），
    /// 且 path 非空——防「已知目录解析/枚举链路失效却不报错」静默 bug。
    #[cfg(windows)]
    #[test]
    fn list_user_dir_lists_desktop() {
        let r = exec_list_user_dir("Desktop", None, 50).unwrap();
        assert_eq!(r.dir, "Desktop");
        assert!(!r.path.is_empty(), "Desktop 路径不应为空");
        // 过滤测试：pattern 为空不过滤，pattern 命中才返回（用固定子串验证过滤逻辑，不依赖目录内容）
        let filtered = exec_list_user_dir("Desktop", Some("__nonexistent_zzz__"), 50).unwrap(); // 不可能命中的子串
        assert!(filtered.entries.is_empty(), "不可能命中的 pattern 应返回空");
    }

    /// 真机冒烟（Windows 默认跑，不依赖特定软件）：注册表 Uninstall 键必须能枚举出条目
    /// 且至少一个能读出非空 DisplayName。防「枚举/读值链路失效却不报错」的静默 bug
    /// （真机 12-11：name_len-1 误用截断 GUID 子键/值名，导致 software_find 对任何软件
    /// 都 found=false，但毫无报错）。任何正常 Windows 装机（自带组件+用户软件）都能通过。
    #[cfg(windows)]
    #[test]
    fn software_find_reads_display_name() {
        let roots = [
            r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall",
            r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        ];
        let mut with_display = 0usize;
        for root in roots {
            if let Ok(keys) = enum_reg_subkeys(root) {
                for sk in keys {
                    let full = format!("{root}\\{sk}");
                    if let Ok(v) = exec_reg_read(&full) {
                        if v.values.iter().any(|x| x.name.eq_ignore_ascii_case("DisplayName") && !x.value.is_empty())
                        {
                            with_display += 1;
                        }
                    }
                }
            }
        }
        assert!(
            with_display > 0,
            "注册表 Uninstall 键无任何可读 DisplayName（读值链路失效，name_len 语义误用类静默 bug）"
        );
    }

    /// software_list 枚举所有已装软件：正常装机必有条目，且每条的 display_name 可读。
    /// 默认跑（不依赖特定软件）——「枚举链路失效」这类静默 bug 当场被测试抓住。
    #[cfg(windows)]
    #[test]
    fn software_list_enumerates() {
        let r = exec_software_list("", 300).expect("software_list 不应报错");
        assert!(
            r.found && r.matches.len() > 0,
            "software_list 未枚举到任何已装软件（枚举链路失效）"
        );
        // 至少有若干条带 display_name（显示名是勾选 UI 的主展示字段）
        let with_name = r.matches.iter().filter(|m| !m.display_name.trim().is_empty()).count();
        assert!(
            with_name > 0,
            "software_list 枚举到的条目均无 display_name（读值链路失效）"
        );
        // 非空 query 走模糊匹配，且结果不超 limit
        let q = exec_software_list("coreldraw", 50).expect("software_list 模糊匹配不应报错");
        assert!(q.matches.len() <= 50, "software_list 超 limit");
    }

    /// 真机冒烟（#[ignore]，CI 不跑）：本机已装 CorelDRAW 时 software_find 必须命中。
    /// 曾因 RegEnumValueW/RegEnumKeyExW 的 name_len 语义误用（-1）截断子键名/值名，
    /// 导致「明明装了却 found=false」（真机 12-11 复现）。此测防回归。
    #[cfg(windows)]
    #[test]
    #[ignore = "requires-local-ui: 需要本机已安装 CorelDRAW"]
    fn software_find_live_coreldraw() {
        let r = exec_software_find("CorelDRAW").unwrap();
        assert!(r.found, "本机应装有 CorelDRAW，但 software_find 未命中（matches={})", r.matches.len());
        assert!(
            r.matches.iter().any(|m| m.display_name.contains("CorelDRAW")),
            "命中条目应含 CorelDRAW：{:?}",
            r.matches.iter().map(|m| m.display_name.as_str()).collect::<Vec<_>>()
        );
    }

    /// 查已安装软件命中判定：大小写不敏感 + 缩写（子序列）命中 + 未命中。
    #[test]
    fn software_entry_hits_matches() {
        assert!(software_entry_hits("CorelDRAW Graphics Suite", r"C:\Program Files\Corel", "{GUID}", "coreldraw"));
        // 缩写近似：cdr 各字符按序出现在 coreldraw（c…d…r），用户用 "cdr" 也能找到 CorelDRAW
        assert!(software_entry_hits("CorelDRAW Graphics Suite", r"C:\Program Files\Corel", "{GUID}", "cdr"));
        assert!(software_entry_hits("", r"C:\Program Files\Godot", "{GUID}", "godot"));
        assert!(!software_entry_hits("Notepad++", "", "{GUID}", "coreldraw"));
        assert!(!software_entry_hits("", "", "no-such-key", "coreldraw"));
    }

    #[test]
    fn is_subsequence_matches() {
        assert!(is_subsequence("cdr", "coreldraw"));
        assert!(is_subsequence("cdr", "coreldraw graphics suite"));
        assert!(!is_subsequence("xyz", "coreldraw"));
        assert!(is_subsequence("", "anything"));
    }

    // split_reg_path
    #[test]
    fn split_reg_path_full() {
        let (root, sub) = split_reg_path("HKCU\\Software\\Microsoft").unwrap();
        assert_eq!(root, "HKCU");
        assert_eq!(sub, "Software\\Microsoft");
    }

    #[test]
    fn split_reg_path_root_only() {
        let (root, sub) = split_reg_path("HKLM").unwrap();
        assert_eq!(root, "HKLM");
        assert_eq!(sub, "");
    }

    #[test]
    fn split_reg_path_empty() {
        assert!(split_reg_path("").is_err());
        assert!(split_reg_path("  ").is_err());
    }

    // format_value_by_type
    #[test]
    fn format_reg_dword() {
        let data = 0u32.to_le_bytes().to_vec();
        assert_eq!(format_value_by_type(4, &data), "0x00000000 (0)");
    }

    #[test]
    fn format_reg_qword() {
        let data = 0x1234u64.to_le_bytes().to_vec();
        assert!(format_value_by_type(11, &data).contains("4660"));
    }

    #[test]
    fn format_reg_sz() {
        // "hi" as UTF-16 LE
        let wide: Vec<u16> = "hi".encode_utf16().collect();
        let data: Vec<u8> = wide.iter().flat_map(|&w| w.to_le_bytes()).collect();
        assert_eq!(format_value_by_type(1, &data), "hi");
    }

    // CLIPBOARD_MAX_CHARS 截断逻辑
    #[test]
    fn clipboard_max_chars_is_reasonable() {
        assert!(CLIPBOARD_MAX_CHARS >= 10_000);
        assert!(CLIPBOARD_MAX_CHARS <= 1_000_000);
    }
}
