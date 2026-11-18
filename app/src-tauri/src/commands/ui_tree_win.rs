//! ui_tree_win.rs — UI Automation 的 Windows 原生实现（仅 cfg(windows) 编译）。
//!
//! 由 ui_tree.rs 调用；所有函数同步（Tauri async command 包一层即可）。
//! COM 采用每线程 CoInitializeEx(APARTMENTTHREADED) + 函数退出 CoUninitialize 配对——
//! 因为 Tauri command 跑在 tokio 线程池，线程不固定，不能假设进程级初始化一次。

#![cfg(windows)]

use crate::error::AppError;
use super::ui_tree::{make_ref, make_snapshot_id, register_snapshot, role_from_control_type, SnapshotResult, UiNode};
use windows::core::BSTR;
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationValuePattern, TreeScope_Descendants, UIA_InvokePatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible,
};

/// COM 初始化守卫：Drop 时自动 CoUninitialize。
struct ComGuard(bool);
impl ComGuard {
    fn new() -> Self {
        // HRESULT(pub i32)。RPC_E_CHANGED_MODE = 0x80010106 表示线程已是 MTA，仍可继续用。
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        ComGuard(hr.is_ok() || hr.0 == 0x8001_0106u32 as i32)
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

/// 实例化 IUIAutomation。
fn automation() -> Result<IUIAutomation, AppError> {
    unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
        .map_err(|e| AppError::new("UIA_INIT_FAILED", format!("UIA 初始化失败: {e}")))
}

/// 读窗口标题。
fn window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let n = GetWindowTextW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

/// 按标题子串找可见顶层窗口，返回 (HWND, title)。空标题则取前台窗口。
fn find_window(title_substr: &str) -> Result<(HWND, String), AppError> {
    if title_substr.trim().is_empty() {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_invalid() {
                return Err(AppError::new("WINDOW_NOT_FOUND", "没有前台窗口"));
            }
            return Ok((hwnd, window_title(hwnd)));
        }
    }
    let needle = title_substr.to_lowercase();
    struct Ctx<'a> {
        needle: &'a str,
        found: Option<(HWND, String)>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx<'_>);
        if IsWindowVisible(hwnd) == true {
            let title = window_title(hwnd);
            if !title.is_empty() && title.to_lowercase().contains(ctx.needle) {
                ctx.found = Some((hwnd, title));
                return false.into();
            }
        }
        true.into()
    }
    let mut ctx = Ctx {
        needle: &needle,
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx<'_> as isize));
    }
    ctx.found
        .ok_or_else(|| AppError::new("WINDOW_NOT_FOUND", format!("找不到标题含「{title_substr}」的窗口")))
}

/// 把 UIA 元素的可交互子节点收集成 UiNode。
fn collect_nodes(uia: &IUIAutomation, root: &IUIAutomationElement, sid: &str, skeleton: bool) -> Result<(Vec<UiNode>, bool), AppError> {
    unsafe {
        let true_cond = uia
            .CreateTrueCondition()
            .map_err(|e| AppError::new("UIA_CONDITION_FAILED", format!("创建条件失败: {e}")))?;
        let arr = root
            .FindAll(TreeScope_Descendants, &true_cond)
            .map_err(|e| AppError::new("UIA_FIND_FAILED", format!("遍历无障碍树失败: {e}")))?;
        let len = arr.Length().unwrap_or(0);
        const MAX_NODES: usize = 300;
        let cap = (len as usize).min(MAX_NODES);
        let mut nodes = Vec::with_capacity(cap);
        for i in 0..len {
            if nodes.len() >= MAX_NODES {
                break;
            }
            let el = match arr.GetElement(i) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let ct = el.CurrentControlType().unwrap_or_default().0;
            let role = match role_from_control_type(ct) {
                Some(r) => r,
                None => continue,
            };
            let name = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
            // 骨架模式：只保留 role + 简短 name，矩形归零，automationId 留空。
            if skeleton {
                nodes.push(UiNode {
                    reference: make_ref(sid, nodes.len()),
                    role: role.to_string(),
                    name,
                    automation_id: String::new(),
                    rect: [0, 0, 0, 0],
                    enabled: true,
                    actions: vec![],
                });
                continue;
            }
            let enabled = el.CurrentIsEnabled().map(|v| v.as_bool()).unwrap_or(false);
            let automation_id = el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default();
            let rect: RECT = el.CurrentBoundingRectangle().unwrap_or_default();
            let mut actions = Vec::new();
            if el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok() {
                actions.push("Invoke".to_string());
            }
            if el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).is_ok() {
                actions.push("Value".to_string());
            }
            nodes.push(UiNode {
                reference: make_ref(sid, nodes.len()),
                role: role.to_string(),
                name,
                automation_id,
                rect: [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top],
                enabled,
                actions,
            });
        }
        Ok((nodes, len as usize > MAX_NODES))
    }
}

/// 语义快照（供 ui_tree.rs 调用）。
pub fn snapshot(title_substr: &str, skeleton: bool) -> Result<SnapshotResult, AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
    let (hwnd, title) = find_window(title_substr)?;
    let sid = make_snapshot_id();
    let root = unsafe { uia.ElementFromHandle(hwnd) }
        .map_err(|e| AppError::new("UIA_ROOT_FAILED", format!("获取窗口根元素失败: {e}")))?;
    let (nodes, truncated) = collect_nodes(&uia, &root, &sid, skeleton)?;
    let ref_count = nodes.len();
    register_snapshot(&sid, hwnd.0 as u64, &nodes);
    Ok(SnapshotResult {
        snapshot_id: sid,
        app: title,
        ref_count,
        tree: nodes,
        truncated,
        skeleton,
    })
}

/// 按 ref 留档的三要素（name / automationId / 同名序）在窗口内重新定位元素。
///
/// 为什么不能只按 name：窗口里同名元素极常见（两个「确定」、同名列表项），
/// 只按 name 遍历会永远命中第一个 → 变成「眼睛看见了、手点到别处」。
/// 定位优先级：automationId 精确匹配 > name + 同名序（1-based）。
fn find_element_by_name(
    uia: &IUIAutomation,
    hwnd: u64,
    name: &str,
    automation_id: &str,
    name_ord: usize,
) -> Result<IUIAutomationElement, AppError> {
    if name.is_empty() && automation_id.is_empty() {
        return Err(AppError::new("STALE_REF", "该引用无名称也无 AutomationId，无法重新定位"));
    }
    unsafe {
        let h = HWND(hwnd as *mut core::ffi::c_void);
        let root = uia
            .ElementFromHandle(h)
            .map_err(|e| AppError::new("UIA_ROOT_FAILED", format!("窗口已关闭或不可访问: {e}")))?;
        let true_cond = uia
            .CreateTrueCondition()
            .map_err(|e| AppError::new("UIA_CONDITION_FAILED", format!("{e}")))?;
        let arr = root
            .FindAll(TreeScope_Descendants, &true_cond)
            .map_err(|e| AppError::new("UIA_FIND_FAILED", format!("{e}")))?;
        let len = arr.Length().unwrap_or(0);
        let mut same_name_seen = 0usize;
        let mut first_name_idx: Option<i32> = None;
        for i in 0..len {
            let el = match arr.GetElement(i) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let aid = el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default();
            // 最强锚点：AutomationId 命中即返回（同一窗口内唯一）
            if !automation_id.is_empty() && aid == automation_id {
                return Ok(el);
            }
            let n = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
            if !name.is_empty() && n == name {
                same_name_seen += 1;
                if same_name_seen == name_ord.max(1) {
                    return Ok(el);
                }
                if first_name_idx.is_none() {
                    first_name_idx = Some(i);
                }
            }
        }
        // 同名序漂移（界面插入/删除了同名元素）：退回第一个同名元素，由调用方决定是否重快照
        if let Some(idx) = first_name_idx {
            if let Ok(el) = arr.GetElement(idx) {
                return Ok(el);
            }
        }
    }
    Err(AppError::new("STALE_REF", "元素已从界面消失，请重新 desktop_snapshot"))
}

/// 按 ref 点击（Invoke）。
pub fn invoke_ref(name: &str, automation_id: &str, name_ord: usize, hwnd: u64) -> Result<(), AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
    let el = find_element_by_name(&uia, hwnd, name, automation_id, name_ord)?;
    unsafe {
        let pattern = el
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .map_err(|e| AppError::new("UIA_INVOKE_FAILED", format!("元素不支持点击: {e}")))?;
        pattern
            .Invoke()
            .map_err(|e| AppError::new("UIA_INVOKE_FAILED", format!("点击失败: {e}")))
    }
}

/// 按 ref 输入文本（ValuePattern.SetValue）。
pub fn set_value_ref(
    name: &str,
    automation_id: &str,
    name_ord: usize,
    hwnd: u64,
    text: &str,
) -> Result<(), AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
    let el = find_element_by_name(&uia, hwnd, name, automation_id, name_ord)?;
    unsafe {
        let pattern = el
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .map_err(|e| AppError::new("UIA_VALUE_FAILED", format!("元素不支持输入: {e}")))?;
        pattern
            .SetValue(&BSTR::from(text))
            .map_err(|e| AppError::new("UIA_VALUE_FAILED", format!("输入失败: {e}")))
    }
}

#[cfg(test)]
mod win_tests {
    use super::*;

    /// 真机探针：需要先打开一个记事本窗口。默认 ignore，手动 `--ignored --nocapture` 跑。
    /// 只输出脱敏统计（节点数/role 分布/ref 绑定率），绝不打印控件 name 文本。
    #[test]
    #[ignore = "需要可见记事本窗口，手动运行"]
    fn probe_notepad_snapshot() {
        let r = match snapshot("Notepad", false) {
            Ok(r) => r,
            Err(e) => panic!("snapshot failed: code={} msg={}", e.code, e.message),
        };
        let mut roles = std::collections::BTreeMap::new();
        let mut ref_ok = 0;
        let mut with_invoke = 0;
        for n in &r.tree {
            *roles.entry(n.role.clone()).or_insert(0usize) += 1;
            if n.reference.starts_with(&format!("@s{}:e", r.snapshot_id)) { ref_ok += 1; }
            if n.actions.iter().any(|a| a == "Invoke") { with_invoke += 1; }
        }
        eprintln!("SNAPSHOT id={} ref_count={} truncated={} roles={:?} ref_ok={} with_invoke={}",
            r.snapshot_id, r.ref_count, r.truncated, roles, ref_ok, with_invoke);
        assert!(r.ref_count > 0, "应至少拿到一个可交互元素");
        assert_eq!(ref_ok, r.ref_count, "所有 ref 都应绑定当前快照代次");
        assert!(with_invoke > 0, "记事本应有可点击按钮");
    }
}

#[cfg(test)]
mod win_stale_tests {
    use super::*;

    /// 真机探针：STALE_REF 安全失败——对不存在的元素执行 invoke，必须报 STALE_REF 而非乱点。
    /// 需要先打开记事本；`--ignored` 手动运行。
    #[test]
    #[ignore = "需要可见记事本窗口，手动运行"]
    fn probe_stale_ref_fails_safe() {
        let r = match snapshot("Notepad", false) {
            Ok(r) => r,
            Err(e) => panic!("snapshot failed: {} {}", e.code, e.message),
        };
        let hwnd = {
            // 从快照拿不到 hwnd（内部字段），用 find_window 再取一次
            find_window("Notepad").unwrap().0.0 as u64
        };
        let err = invoke_ref("___绝对不存在的元素___xyz", "", 1, hwnd).unwrap_err();
        eprintln!("STALE_PROBE code={} msg={}", err.code, err.message);
        assert_eq!(err.code, "STALE_REF", "元素消失必须安全失败为 STALE_REF");
        let _ = r;
    }
}
