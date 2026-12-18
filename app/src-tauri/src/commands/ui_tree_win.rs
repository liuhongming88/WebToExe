//! ui_tree_win.rs — UI Automation 的 Windows 原生实现（仅 cfg(windows) 编译）。
//!
//! 由 ui_tree.rs 调用；所有函数同步（Tauri async command 包一层即可）。
//! COM 采用每线程 CoInitializeEx(APARTMENTTHREADED) + 函数退出 CoUninitialize 配对——
//! 因为 Tauri command 跑在 tokio 线程池，线程不固定，不能假设进程级初始化一次。

#![cfg(windows)]

use super::ui_tree::{
    make_ref, make_snapshot_id, register_snapshot, role_from_control_type, RootTarget,
    SnapshotResult, UiNode,
};
use crate::error::AppError;
use windows::core::BSTR;
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
    IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, TreeScope_Descendants, UIA_ExpandCollapsePatternId,
    UIA_InvokePatternId, UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, IsWindow,
    IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
};

/// COM 初始化守卫：Drop 时自动 CoUninitialize。
struct ComGuard(bool);
impl ComGuard {
    fn new() -> Self {
        // HRESULT(pub i32)。RPC_E_CHANGED_MODE = 0x80010106 表示线程已是 MTA：
        // 本次 CoInitializeEx **没有增加引用计数**，可继续用 COM，但 Drop 时绝不能
        // CoUninitialize——否则卸掉的是别人持有的初始化（体检#3）。
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        ComGuard(hr.is_ok())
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

/// 枚举标题含 needle 的可见顶层窗口（小写匹配）。
fn enum_matching_windows(needle: &str) -> Vec<(HWND, String)> {
    struct Ctx<'a> {
        needle: &'a str,
        found: Vec<(HWND, String)>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx<'_>);
        if IsWindowVisible(hwnd) == true {
            let title = window_title(hwnd);
            if !title.is_empty() && title.to_lowercase().contains(ctx.needle) {
                ctx.found.push((hwnd, title));
            }
        }
        true.into()
    }
    let mut ctx = Ctx {
        needle,
        found: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx<'_> as isize));
    }
    ctx.found
}

/// 按标题子串找可见顶层窗口（旧语义：第一个命中，供真机探针测试用）。
fn find_window(title_substr: &str) -> Result<(HWND, String), AppError> {
    let needle = title_substr.to_lowercase();
    if needle.is_empty() {
        return resolve_window(title_substr, None);
    }
    enum_matching_windows(&needle)
        .into_iter()
        .next()
        .ok_or_else(|| {
            AppError::new(
                "WINDOW_NOT_FOUND",
                format!("找不到标题含「{title_substr}」的窗口"),
            )
        })
}

/// V9.4 agent-desktop 蒸馏②：多窗口消歧。
/// - `window_id` 给定 → 直接钉住该窗口（快照结果回传 windowId 供后续复用）；
/// - 标题留空 → 前台窗口；
/// - 多个命中且未指定 window_id → `AMBIGUOUS_TARGET`，消息里列候选窗口，绝不瞎选第一个。
fn resolve_window(title_substr: &str, window_id: Option<u64>) -> Result<(HWND, String), AppError> {
    if let Some(id) = window_id {
        let hwnd = HWND(id as *mut core::ffi::c_void);
        // 体检#4：只判空不够——窗口关闭后 HWND 会被系统回收复用，
        // 不校验 IsWindow 会在 TTL 内对着无关新窗口执行动作。
        if hwnd.is_invalid() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(AppError::new(
                "WINDOW_NOT_FOUND",
                format!("window_id={id} 无效或窗口已关闭"),
            ));
        }
        return Ok((hwnd, window_title(hwnd)));
    }
    if title_substr.trim().is_empty() {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_invalid() {
            return Err(AppError::new("WINDOW_NOT_FOUND", "没有前台窗口"));
        }
        return Ok((hwnd, window_title(hwnd)));
    }
    let needle = title_substr.to_lowercase();
    let matches = enum_matching_windows(&needle);
    match matches.len() {
        0 => Err(AppError::new(
            "WINDOW_NOT_FOUND",
            format!("找不到标题含「{title_substr}」的窗口"),
        )),
        1 => Ok(matches.into_iter().next().unwrap()),
        _ => {
            let cands: Vec<(u64, String)> = matches
                .iter()
                .take(8)
                .map(|(h, t)| (h.0 as u64, t.clone()))
                .collect();
            Err(AppError::new(
                "AMBIGUOUS_TARGET",
                format!(
                    "标题含「{title_substr}」的窗口有 {} 个，请用 windowId 指定其一：{}",
                    matches.len(),
                    crate::commands::ui_tree::format_ambiguous(&cands)
                ),
            ))
        }
    }
}

/// 把 UIA 元素的可交互子节点收集成 UiNode。
fn collect_nodes(
    uia: &IUIAutomation,
    root: &IUIAutomationElement,
    sid: &str,
    skeleton: bool,
) -> Result<(Vec<UiNode>, bool), AppError> {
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
            let automation_id = el
                .CurrentAutomationId()
                .map(|b| b.to_string())
                .unwrap_or_default();
            let rect: RECT = el.CurrentBoundingRectangle().unwrap_or_default();
            let mut actions = Vec::new();
            if el
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .is_ok()
            {
                actions.push("Invoke".to_string());
            }
            if el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .is_ok()
            {
                actions.push("Value".to_string());
            }
            // V9.4 agent-desktop 蒸馏①：补全控制模式——复选框/开关（Toggle）、
            // 树节点/下拉/分组（ExpandCollapse）、列表/标签页选择（SelectionItem）。
            // 缺这些时CheckBox/TreeItem/TabItem 只能退坐标点击，违背 UIA 纪律。
            if el
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .is_ok()
            {
                actions.push("Toggle".to_string());
            }
            if el
                .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
                .is_ok()
            {
                actions.push("ExpandCollapse".to_string());
            }
            if el
                .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
                .is_ok()
            {
                actions.push("Select".to_string());
            }
            nodes.push(UiNode {
                reference: make_ref(sid, nodes.len()),
                role: role.to_string(),
                name,
                automation_id,
                rect: [
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                ],
                enabled,
                actions,
            });
        }
        Ok((nodes, len as usize > MAX_NODES))
    }
}

/// 语义快照（供 ui_tree.rs 调用）。
///
/// V9.4 agent-desktop 蒸馏②③：`window_id` 钉窗口消歧；`root` 给定则只收集该 ref
/// 子树（密集界面先骨架后钻取），root 所在窗口即目标窗口。
pub fn snapshot(
    title_substr: &str,
    skeleton: bool,
    window_id: Option<u64>,
    root: Option<&RootTarget>,
) -> Result<SnapshotResult, AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
    let (hwnd, title) = resolve_window(title_substr, window_id)?;
    let sid = make_snapshot_id();
    let win_root = unsafe { uia.ElementFromHandle(hwnd) }
        .map_err(|e| AppError::new("UIA_ROOT_FAILED", format!("获取窗口根元素失败: {e}")))?;
    let root_el = match root {
        Some(r) => {
            find_element_by_name(&uia, hwnd.0 as u64, &r.name, &r.automation_id, r.name_ord)?
        }
        None => win_root,
    };
    let (nodes, truncated) = collect_nodes(&uia, &root_el, &sid, skeleton)?;
    let ref_count = nodes.len();
    register_snapshot(&sid, hwnd.0 as u64, &nodes);
    Ok(SnapshotResult {
        snapshot_id: sid,
        app: title,
        window_id: hwnd.0 as u64,
        ref_count,
        tree: nodes,
        truncated,
        skeleton,
    })
}

/// 窗口 UI 指纹（节点数 + 控件类型 + 名称的 FNV 哈希），供动作后等待判定「界面变没变」。
/// 只读名称用于哈希，不落盘不外传（隐私纪律同 snapshot）。
pub fn window_fingerprint(hwnd: u64) -> Result<u64, AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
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
        let len = (arr.Length().unwrap_or(0) as usize).min(3000);
        let mut pairs: Vec<(i32, String)> = Vec::with_capacity(len);
        for i in 0..len as i32 {
            let Ok(el) = arr.GetElement(i as i32) else {
                continue;
            };
            let ct = el.CurrentControlType().unwrap_or_default().0;
            let n = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
            pairs.push((ct, n));
        }
        Ok(crate::commands::ui_tree::fingerprint_of(&pairs))
    }
}

/// V9.4 agent-desktop 蒸馏④：动作后等待——轮询钉住窗口的指纹，直到界面变化或超时。
/// 返回 (实际等待毫秒, 是否观察到变化)。wait_ms=0 直接 (0,false)。
pub fn wait_ui_change(hwnd: u64, before: u64, wait_ms: u64) -> (u64, bool) {
    let cap = wait_ms.min(5000);
    if cap == 0 {
        return (0, false);
    }
    let start = std::time::Instant::now();
    loop {
        std::thread::sleep(std::time::Duration::from_millis(150));
        let elapsed = start.elapsed().as_millis() as u64;
        if elapsed >= cap {
            return (elapsed, false);
        }
        if let Ok(fp) = window_fingerprint(hwnd) {
            if fp != before {
                return (elapsed, true);
            }
        }
        // 体检#8：遍历后再判一次帽——密集窗口单次指纹遍历可达秒级，
        // 只在遍历前判帽会让实际等待远超 wait_ms。
        let after = start.elapsed().as_millis() as u64;
        if after >= cap {
            return (after, false);
        }
    }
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
        return Err(AppError::new(
            "STALE_REF",
            "该引用无名称也无 AutomationId，无法重新定位",
        ));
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
        for i in 0..len {
            let el = match arr.GetElement(i) {
                Ok(e) => e,
                Err(_) => continue,
            };
            let aid = el
                .CurrentAutomationId()
                .map(|b| b.to_string())
                .unwrap_or_default();
            // 最强锚点：AutomationId 命中即返回（同一窗口内唯一）
            if !automation_id.is_empty() && aid == automation_id {
                return Ok(el);
            }
            let n = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
            // 体检#2：计序只数可交互 role，与快照留档 name_ord 同口径；
            // 否则 Text/Pane 同名元素占序 → 命中错控件。
            let ct = el.CurrentControlType().unwrap_or_default().0;
            if !name.is_empty() && n == name && crate::commands::ui_tree::counts_toward_name_ord(ct)
            {
                same_name_seen += 1;
                if same_name_seen == name_ord.max(1) {
                    return Ok(el);
                }
            }
        }
        // 体检#2：同名序漂移（界面插入/删除了同名元素）绝不静默退回第一个同名元素——
        // 那正是「眼看见、手点别处」。安全失败为 STALE_REF，迫使调用方重快照。
    }
    Err(AppError::new(
        "STALE_REF",
        "元素已从界面消失或同名序已漂移，请重新 desktop_snapshot",
    ))
}

/// P1-6 三级兜底第一级「快照重试」的定位原语：读元素**实时**矩形（物理像素）。
/// 与快照留档的 rect 相比，它反映界面滚动/布局变化后的真实位置。
/// 返回 [x, y, w, h]；元素已消失或矩形为空时返回 None（由调用方转下一级兜底）。
pub fn locate_rect(
    name: &str,
    automation_id: &str,
    name_ord: usize,
    hwnd: u64,
) -> Option<[i32; 4]> {
    let _com = ComGuard::new();
    let uia = automation().ok()?;
    let el = find_element_by_name(&uia, hwnd, name, automation_id, name_ord).ok()?;
    let r: RECT = unsafe { el.CurrentBoundingRectangle() }.ok()?;
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    if w <= 0 || h <= 0 {
        return None;
    }
    Some([r.left, r.top, w, h])
}

/// P1-6 三级兜底第二级「键鼠回退」的前置：把目标窗口置前台（SendInput 打到焦点窗口）。
/// 已在前台则不重复调用，避免多余抢焦点；失败返回 false 让调用方转第三级明确报错。
pub fn bring_to_front(hwnd: u64) -> bool {
    unsafe {
        let h = HWND(hwnd as *mut core::ffi::c_void);
        if !IsWindow(Some(h)).as_bool() {
            return false;
        }
        let fg = GetForegroundWindow();
        if !fg.is_invalid() && fg.0 == h.0 {
            return true;
        }
        let _ = ShowWindow(h, SW_RESTORE);
        SetForegroundWindow(h).as_bool()
    }
}

/// V9.4 agent-desktop 蒸馏①④：按 ref 执行模式动作 + 可选动作后等待。
///
/// action（小写）：invoke / toggle / expand / collapse / select / value（value 需 text）。
/// 返回 (等待毫秒, 界面是否变化)；wait_ms=0 不等待。等待只观察 ref 原窗口（钉住 hwnd），
/// 不跨窗口乱看；指纹读失败时静默跳过等待，绝不把等待失败当动作失败。
pub fn act_ref(
    name: &str,
    automation_id: &str,
    name_ord: usize,
    hwnd: u64,
    action: &str,
    text: Option<&str>,
    wait_ms: u64,
) -> Result<(u64, bool), AppError> {
    let _com = ComGuard::new();
    let uia = automation()?;
    let el = find_element_by_name(&uia, hwnd, name, automation_id, name_ord)?;
    // 体检#7：不等待就不做动作前指纹——省掉一次 FindAll≤3000 的全树遍历。
    let before = if wait_ms > 0 {
        window_fingerprint(hwnd).ok()
    } else {
        None
    };
    unsafe {
        match action {
            "invoke" => {
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("元素不支持点击: {e}")))?;
                p.Invoke()
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("点击失败: {e}")))?;
            }
            "toggle" => {
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    .map_err(|e| {
                        AppError::new("UIA_ACT_FAILED", format!("元素不支持开关切换: {e}"))
                    })?;
                p.Toggle()
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("切换失败: {e}")))?;
            }
            "expand" => {
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                        UIA_ExpandCollapsePatternId,
                    )
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("元素不支持展开: {e}")))?;
                p.Expand()
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("展开失败: {e}")))?;
            }
            "collapse" => {
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                        UIA_ExpandCollapsePatternId,
                    )
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("元素不支持收起: {e}")))?;
                p.Collapse()
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("收起失败: {e}")))?;
            }
            "select" => {
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("元素不支持选中: {e}")))?;
                p.Select()
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("选中失败: {e}")))?;
            }
            "value" => {
                let t = text.ok_or_else(|| AppError::new("BAD_ARGS", "action=value 需要 text"))?;
                let p = el
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("元素不支持输入: {e}")))?;
                p.SetValue(&BSTR::from(t))
                    .map_err(|e| AppError::new("UIA_ACT_FAILED", format!("输入失败: {e}")))?;
            }
            other => {
                return Err(AppError::new(
                    "UNSUPPORTED_ACTION",
                    format!("不支持的动作「{other}」：invoke/toggle/expand/collapse/select/value"),
                ));
            }
        }
    }
    Ok(match before {
        Some(fp) if wait_ms > 0 => wait_ui_change(hwnd, fp, wait_ms),
        _ => (0, false),
    })
}

/// 按 ref 点击（Invoke）。保留旧入口兼容真机探针。
pub fn invoke_ref(
    name: &str,
    automation_id: &str,
    name_ord: usize,
    hwnd: u64,
) -> Result<(), AppError> {
    act_ref(name, automation_id, name_ord, hwnd, "invoke", None, 0).map(|_| ())
}

/// 按 ref 输入文本（ValuePattern.SetValue）。保留旧入口兼容真机探针。
pub fn set_value_ref(
    name: &str,
    automation_id: &str,
    name_ord: usize,
    hwnd: u64,
    text: &str,
) -> Result<(), AppError> {
    act_ref(name, automation_id, name_ord, hwnd, "value", Some(text), 0).map(|_| ())
}

#[cfg(test)]
mod win_tests {
    use super::*;

    /// 真机探针：需要先打开一个记事本窗口。默认 ignore，手动 `--ignored --nocapture` 跑。
    /// 只输出脱敏统计（节点数/role 分布/ref 绑定率），绝不打印控件 name 文本。
    #[test]
    #[ignore = "requires-local-ui: 需要可见记事本窗口，手动运行"]
    fn probe_notepad_snapshot() {
        let r = match snapshot("Notepad", false, None, None) {
            Ok(r) => r,
            Err(e) => panic!("snapshot failed: code={} msg={}", e.code, e.message),
        };
        let mut roles = std::collections::BTreeMap::new();
        let mut ref_ok = 0;
        let mut with_invoke = 0;
        for n in &r.tree {
            *roles.entry(n.role.clone()).or_insert(0usize) += 1;
            if n.reference.starts_with(&format!("@s{}:e", r.snapshot_id)) {
                ref_ok += 1;
            }
            if n.actions.iter().any(|a| a == "Invoke") {
                with_invoke += 1;
            }
        }
        eprintln!(
            "SNAPSHOT id={} ref_count={} truncated={} roles={:?} ref_ok={} with_invoke={}",
            r.snapshot_id, r.ref_count, r.truncated, roles, ref_ok, with_invoke
        );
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
    #[ignore = "requires-local-ui: 需要可见记事本窗口，手动运行"]
    fn probe_stale_ref_fails_safe() {
        let r = match snapshot("Notepad", false, None, None) {
            Ok(r) => r,
            Err(e) => panic!("snapshot failed: {} {}", e.code, e.message),
        };
        let hwnd = {
            // 从快照拿不到 hwnd（内部字段），用 find_window 再取一次
            find_window("Notepad").unwrap().0 .0 as u64
        };
        let err = invoke_ref("___绝对不存在的元素___xyz", "", 1, hwnd).unwrap_err();
        eprintln!("STALE_PROBE code={} msg={}", err.code, err.message);
        assert_eq!(err.code, "STALE_REF", "元素消失必须安全失败为 STALE_REF");
        let _ = r;
    }
}
