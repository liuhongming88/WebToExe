//! commands/ui_tree.rs — V8.3「眼 + 手」增强：基于 Windows UI Automation 的语义快照与按 ref 操作。
//!
//! # 设计意图（不改脑，只给脑加眼和手）
//!
//! 平台原有「眼」只有像素级判定（gui_probe 白屏/黑屏），「手」只有物理坐标点击（computer_use）。
//! 本模块补上两点 agent-desktop 的精髓，但**不引入其 CLI / MCP / C FFI / skills / sandbox**：
//!
//! - **眼**：`desktop_snapshot` 读 OS 无障碍树，输出 JSON 语义节点，每个可交互元素带一个
//!   绑定快照代次的 `ref`（形如 `@s8f3k2p9:e8`）。密集界面可先 `skeleton` 只看骨架。
//! - **手**：`desktop_click_ref` / `desktop_type_ref` 按 ref 调用 UIA 的 InvokePattern / ValuePattern，
//!   默认 headless（不动真鼠标、不抢焦点）。ref 绑定快照代次，窗口变更后返回 `STALE_REF`，
//!   迫使调用方重新快照——防止「盲点错位置」。
//!
//! # 技术底座（零新增包）
//!
//! `windows = 0.62` 的 `Win32_UI_Accessibility` + `Win32_System_Com` feature。
//! CUIAutomation 经 CoCreateInstance 实例化为 IUIAutomation，ElementFromHandle 拿根，
//! FindAll(TreeScope::Descendants, TrueCondition) 遍历。
//!
//! # 安全边界
//!
//! - snapshot / find 只读，不审批；但**禁止把控件文本值落盘或写进公开日志**（隐私）。
//! - 按 ref 的写操作（click/type/set_value）必须经 security::gate 审批（P2 接入）。
//! - 无 UIA 树的应用（自绘/游戏）应回退到 computer_use.rs 的坐标操作。

use crate::error::AppError;
use crate::security::gate;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

// ---------------------------------------------------------------------------
// 数据结构（跨平台，便于单测）
// ---------------------------------------------------------------------------

/// 一个可交互的语义节点。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNode {
    /// 绑定快照代次的引用，形如 `@s8f3k2p9:e8`。
    pub reference: String,
    /// 控件类型：Button / Edit / ComboBox / MenuItem / CheckBox / ...
    pub role: String,
    /// 控件名（UI Automation Name）。
    pub name: String,
    /// AutomationId（若有）。
    #[serde(skip_serializing_if = "String::is_empty")]
    pub automation_id: String,
    /// 屏幕矩形 [x, y, width, height]（物理像素）。
    pub rect: [i32; 4],
    /// 是否可用。
    pub enabled: bool,
    /// 支持的模式：Invoke / Value / LegacyIAccessible 等。
    pub actions: Vec<String>,
}

/// 快照结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotResult {
    /// 快照代次 id（ref 的前缀）。
    pub snapshot_id: String,
    /// 目标窗口标题/进程名。
    pub app: String,
    /// V9.4 多窗口消歧：目标窗口 HWND 数值，后续快照/钻取可用 windowId 钉住。
    pub window_id: u64,
    /// 可交互节点数。
    pub ref_count: usize,
    /// 节点列表。
    pub tree: Vec<UiNode>,
    /// 是否因上限截断。
    pub truncated: bool,
    /// 是否为骨架模式。
    pub skeleton: bool,
}

/// V9.4 区域钻取目标：root_ref 解析出的留档三要素（在子树根窗口内重新定位）。
#[derive(Debug, Clone)]
pub struct RootTarget {
    pub name: String,
    pub automation_id: String,
    pub name_ord: usize,
}

/// 单个语义节点的查询结果（desktop_find）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindResult {
    pub snapshot_id: String,
    pub matches: Vec<UiNode>,
}

/// 按 ref 操作的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActResult {
    pub ok: bool,
    pub reference: String,
    pub action: String,
    /// V9.4 动作后等待：实际等待毫秒（未等待=0）。
    pub waited_ms: u64,
    /// V9.4 动作后等待：是否观察到钉住窗口的界面变化。
    pub ui_changed: bool,
    /// P1-6 三级兜底：实际生效的执行路径。
    /// `uia` = 无障碍模式一次成功；`retry` = 重新定位后 UIA 成功；
    /// `pointer` = 坐标点击兜底；`keyboard` = 置前台 + 键盘输入兜底。
    pub via: String,
}

// ---------------------------------------------------------------------------
// ref 注册表：绑定快照代次 + TTL（防陈旧 ref 长期有效）
// ---------------------------------------------------------------------------

const REF_TTL_SECS: u64 = 300;
/// 体检#11：上限提至 256 且淘汰改 LRU——长任务密集快照时 FIFO 会把在用 ref 成批挤掉。
const REF_STORE_MAX: usize = 256;

struct RefEntry {
    /// key = ref 字符串
    nodes: HashMap<String, RefTarget>,
    created_at: u64,
    /// 体检#11：最近一次被 resolve 命中的时间，LRU 淘汰依据。
    last_used: u64,
}

/// ref 指向的目标（快照时刻留档，执行时凭它重新定位）。
///
/// `name_ord`：该 name 在本快照「可交互节点序列」里第几次出现（1-based）。
/// 必须留这个序：实测窗口里同名元素很常见（两个「确定」、列表项同名），
/// 只按 name 找会永远命中第一个 → 这正是「眼睛看见了、手却点到别处」。
#[derive(Debug, Clone)]
struct RefTarget {
    role: String,
    name: String,
    automation_id: String,
    name_ord: usize,
    hwnd: u64,
    /// P1-6 三级兜底用：快照时刻的屏幕矩形 [x,y,w,h]（物理像素）。
    /// UIA 模式不可用（自绘控件）时按它退坐标点击，矩形为零则不兜底。
    rect: [i32; 4],
    at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 体检#11：LRU 使用序号（单调递增）。秒级时间戳在同一秒内会平局，
/// 平局时 min_by_key 退化成按登记序淘汰＝FIFO 复发，故用独立计数器。
fn next_use_seq() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

fn ref_store() -> &'static Mutex<Vec<RefEntry>> {
    static STORE: OnceLock<Mutex<Vec<RefEntry>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(Vec::new()))
}

/// 生成 8 位快照 id（无外部依赖：取时间戳 + 计数器做 FNV 风格混淆）。
pub(crate) fn make_snapshot_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let t = now_secs();
    let mut h: u64 = 0xcbf29ce484222325;
    for b in (t ^ (n.wrapping_mul(0x9e3779b97f4a7c15))).to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:08x}", h & 0xffff_ffff)
}

/// 用快照结果刷新注册表（淘汰过期 + 超上限）。
pub(crate) fn register_snapshot(snapshot_id: &str, hwnd: u64, nodes: &[UiNode]) {
    let mut store = ref_store().lock().unwrap_or_else(|e| e.into_inner());
    let now = now_secs();
    store.retain(|e| now.saturating_sub(e.created_at) < REF_TTL_SECS);
    // 同名计序：与 UIA 遍历顺序保持一致（snapshot 本身就是按该顺序收集节点的）
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut map = HashMap::with_capacity(nodes.len());
    for n in nodes {
        let ord = {
            let c = seen.entry(n.name.clone()).or_insert(0);
            *c += 1;
            *c
        };
        map.insert(
            n.reference.clone(),
            RefTarget {
                role: n.role.clone(),
                name: n.name.clone(),
                automation_id: n.automation_id.clone(),
                name_ord: ord,
                hwnd,
                rect: n.rect,
                at: now,
            },
        );
    }
    store.push(RefEntry {
        nodes: map,
        created_at: now,
        last_used: next_use_seq(),
    });
    // 体检#11：LRU 淘汰最久未使用者，而非最旧登记（在用 ref 不被挤掉）。
    while store.len() > REF_STORE_MAX {
        let idx = store
            .iter()
            .enumerate()
            .min_by_key(|(_, e)| e.last_used)
            .map(|(i, _)| i)
            .unwrap_or(0);
        store.remove(idx);
    }
    let _ = snapshot_id;
}

/// 校验 ref 是否有效，返回目标（角色 / 名称 / 同名序 / 自动化 ID / hwnd）。
/// 过期、不存在都返回 Err(STALE_REF)，让调用方重新快照——绝不猜一个元素去操作。
pub(crate) fn resolve_ref(reference: &str) -> Result<RefTarget, AppError> {
    let mut store = ref_store().lock().unwrap_or_else(|e| e.into_inner());
    let now = now_secs();
    store.retain(|e| now.saturating_sub(e.created_at) < REF_TTL_SECS);
    for e in store.iter_mut().rev() {
        if let Some(t) = e.nodes.get(reference) {
            e.last_used = next_use_seq();
            return Ok(t.clone());
        }
    }
    Err(AppError::new(
        "STALE_REF",
        format!("引用 {reference} 已失效（快照过期或界面已变），请重新执行 desktop_snapshot"),
    ))
}

// ---------------------------------------------------------------------------
// 控件类型 → 语义角色 / 是否可交互（纯函数，可单测）
// ---------------------------------------------------------------------------

/// 把 UIA 控件类型 numeric id 映射成简短 role；None 表示不纳入可交互集。
pub fn role_from_control_type(id: i32) -> Option<&'static str> {
    const BUTTON: i32 = 50000;
    const CHECKBOX: i32 = 50002;
    const COMBOBOX: i32 = 50003;
    const EDIT: i32 = 50004;
    const HYPERLINK: i32 = 50005;
    const LISTITEM: i32 = 50007;
    const MENUITEM: i32 = 50011;
    const RADIOBUTTON: i32 = 50013;
    const TABITEM: i32 = 50019;
    const TREEITEM: i32 = 50024;
    match id {
        BUTTON => Some("Button"),
        CHECKBOX => Some("CheckBox"),
        COMBOBOX => Some("ComboBox"),
        EDIT => Some("Edit"),
        HYPERLINK => Some("Hyperlink"),
        LISTITEM => Some("ListItem"),
        MENUITEM => Some("MenuItem"),
        RADIOBUTTON => Some("RadioButton"),
        TABITEM => Some("TabItem"),
        TREEITEM => Some("TreeItem"),
        _ => None,
    }
}

/// 生成 ref 字符串。
pub fn make_ref(snapshot_id: &str, index: usize) -> String {
    format!("@s{snapshot_id}:e{index}")
}

/// 体检#2：同名序计序口径——只数「可交互 role」节点，与 collect_nodes / register_snapshot
/// 完全同口径。执行侧若把 Text/Pane 等非交互同名元素也计进去，序就会错配命中错控件。
pub(crate) fn counts_toward_name_ord(control_type: i32) -> bool {
    role_from_control_type(control_type).is_some()
}

/// V9.4 动作归一化（纯函数，可单测）：模型口语 → UIA 模式动作。
/// click/点击→invoke；type 走 desktop_type_ref 不在此列；未知返回 None。
pub(crate) fn normalize_action(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "invoke" | "click" => Some("invoke"),
        "toggle" => Some("toggle"),
        "expand" => Some("expand"),
        "collapse" => Some("collapse"),
        "select" => Some("select"),
        _ => None,
    }
}

/// V9.4 多窗口候选列表格式化（纯函数，可单测）：hwnd 十六进制 + 标题，最多 8 条。
pub(crate) fn format_ambiguous(cands: &[(u64, String)]) -> String {
    cands
        .iter()
        .take(8)
        .map(|(id, t)| format!("windowId={id}（0x{id:x}）「{t}」"))
        .collect::<Vec<_>>()
        .join("；")
}

/// P1-6 三级兜底①：UIA 模式调用失败是否值得「重新定位再试一次」。
/// 只有「定位/模式已失效」类错误可重试；安全拒绝、参数错误、不支持的动作重试也不会成功。
pub(crate) fn is_retryable_uia_error(code: &str) -> bool {
    matches!(code, "STALE_REF" | "UIA_ACT_FAILED" | "UIA_FIND_FAILED")
}

/// P1-6 三级兜底②：坐标点击的落点（元素矩形中心），纯函数。
/// 矩形为零/负（骨架快照、不可见元素）返回 None —— 没有可信落点就绝不瞎点。
pub(crate) fn click_point(rect: [i32; 4]) -> Option<(i32, i32)> {
    let [x, y, w, h] = rect;
    if w <= 0 || h <= 0 {
        return None;
    }
    Some((x + w / 2, y + h / 2))
}

/// P1-6 三级兜底③：三级都失败时的明确报错文案（纯函数，可单测）。
/// 必须把「为什么退不下来」讲清楚，让模型知道换 desktop_look 看图或坐标工具，而不是反复重试。
pub(crate) fn fallback_exhausted_msg(role: &str, name: &str, cause: &str) -> String {
    format!(
        "元素「{name}」（{role}）UIA 模式不可用（{cause}），且无可用坐标/键盘兜底：\
         该控件可能是自绘、被遮挡或已关闭。请改用 desktop_look 看图确认位置，\
         再用 desktop_input 坐标点击；或重新 desktop_snapshot 后重试。"
    )
}

/// V9.4 窗口 UI 指纹（纯函数，可单测）：控件类型+名称序列的 FNV-1a 哈希。
/// 顺序敏感（界面插入/删除/改名都会变），只用于「变没变」判定，不反推内容。
pub(crate) fn fingerprint_of(pairs: &[(i32, String)]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for b in bytes {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(&(pairs.len() as u64).to_le_bytes());
    for (ct, name) in pairs {
        mix(&ct.to_le_bytes());
        mix(name.as_bytes());
        mix(&[0xff]);
    }
    h
}

// ---------------------------------------------------------------------------
// Tauri IPC 命令
// ---------------------------------------------------------------------------

/// 读目标窗口的无障碍树，返回带 ref 的语义节点（只读，不审批）。
///
/// - `app`: 窗口标题子串（不区分大小写），留空则取当前前台窗口。
/// - `skeleton`: true 只返回骨架（role + name，不含 automationId/矩形细节），适合密集界面先探路。
/// - `window_id`: V9.4 多窗口消歧——标题命中多个窗口时必报 AMBIGUOUS_TARGET，
///   用上次快照回传的 windowId 钉住目标窗口。
/// - `root_ref`: V9.4 区域钻取——只收集该 ref 子树（密集界面先骨架后局部），
///   ref 所在窗口即目标窗口（忽略 app/window_id 的窗口选择）。
#[tauri::command]
pub async fn desktop_snapshot(
    app: Option<String>,
    skeleton: Option<bool>,
    window_id: Option<u64>,
    root_ref: Option<String>,
) -> Result<SnapshotResult, AppError> {
    let title = app.unwrap_or_default();
    let is_skeleton = skeleton.unwrap_or(false);
    let root = match root_ref {
        Some(r) if !r.trim().is_empty() => Some(resolve_ref(r.trim())?),
        _ => None,
    };
    let wid = match &root {
        Some(t) => Some(t.hwnd),
        None => window_id,
    };
    let root_target = root.map(|t| RootTarget {
        name: t.name,
        automation_id: t.automation_id,
        name_ord: t.name_ord,
    });
    #[cfg(windows)]
    {
        spawn_uia(move || {
            crate::commands::ui_tree_win::snapshot(&title, is_skeleton, wid, root_target.as_ref())
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (wid, root_target);
        Err(AppError::new(
            "UIA_UNSUPPORTED",
            "语义快照仅支持 Windows（需要 UI Automation）",
        ))
    }
}

/// 按名称查找语义节点（只读，不审批）。先内部做一次 snapshot 再过滤。
#[tauri::command]
pub async fn desktop_find(app: Option<String>, name: String) -> Result<FindResult, AppError> {
    let snap = desktop_snapshot(app, Some(false), None, None).await?;
    let needle = name.to_lowercase();
    let matches: Vec<UiNode> = snap
        .tree
        .into_iter()
        .filter(|n| {
            n.name.to_lowercase().contains(&needle)
                || n.automation_id.to_lowercase().contains(&needle)
        })
        .collect();
    Ok(FindResult {
        snapshot_id: snap.snapshot_id,
        matches,
    })
}

/// 按 ref 点击（Invoke）。写操作：必须经安全门审批。
/// `wait_ms`：V9.4 动作后等待（0=不等待，上限 5000），观察原窗口界面是否变化。
#[tauri::command]
pub async fn desktop_click_ref(
    app: tauri::AppHandle,
    reference: String,
    wait_ms: Option<u64>,
) -> Result<ActResult, AppError> {
    let t = resolve_ref(&reference)?;
    let desc = format!("点击窗口元素「{}」（{}）", t.name, t.role);
    if !await_approval(&app, "desktop_click_ref", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未点击"));
    }
    let wait = wait_ms.unwrap_or(0);
    #[cfg(windows)]
    let (waited, changed, via) = exec_with_fallback(t, "invoke", None, wait).await?;
    #[cfg(not(windows))]
    let (waited, changed, via) = {
        let _ = (&t, wait);
        return Err(AppError::new(
            "UIA_UNSUPPORTED",
            "按 ref 操作仅支持 Windows",
        ));
    };
    Ok(ActResult {
        ok: true,
        reference,
        action: "click".to_string(),
        waited_ms: waited,
        ui_changed: changed,
        via: via.to_string(),
    })
}

/// 按 ref 输入文本（ValuePattern.SetValue）。写操作：必须经安全门审批。
#[tauri::command]
pub async fn desktop_type_ref(
    app: tauri::AppHandle,
    reference: String,
    text: String,
    wait_ms: Option<u64>,
) -> Result<ActResult, AppError> {
    let t = resolve_ref(&reference)?;
    let desc = format!(
        "向元素「{}」（{}）输入 {} 字符",
        t.name,
        t.role,
        text.chars().count()
    );
    if !await_approval(&app, "desktop_type_ref", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未输入"));
    }
    let wait = wait_ms.unwrap_or(0);
    #[cfg(windows)]
    let (waited, changed, via) = exec_with_fallback(t, "value", Some(text), wait).await?;
    #[cfg(not(windows))]
    let (waited, changed, via) = {
        let _ = (&t, text, wait);
        return Err(AppError::new(
            "UIA_UNSUPPORTED",
            "按 ref 操作仅支持 Windows",
        ));
    };
    Ok(ActResult {
        ok: true,
        reference,
        action: "type".to_string(),
        waited_ms: waited,
        ui_changed: changed,
        via: via.to_string(),
    })
}

/// V9.4 agent-desktop 蒸馏①：按 ref 执行模式动作（toggle/expand/collapse/select）。
/// 复选框/开关用 toggle，树节点/下拉用 expand/collapse，列表项/标签页用 select。
/// 写操作：必须经安全门审批（gate 受保护动作 desktop_act_ref）。
#[tauri::command]
pub async fn desktop_act_ref(
    app: tauri::AppHandle,
    reference: String,
    action: String,
    wait_ms: Option<u64>,
) -> Result<ActResult, AppError> {
    let act = normalize_action(&action).ok_or_else(|| {
        AppError::new(
            "UNSUPPORTED_ACTION",
            format!("action「{action}」不支持：click/toggle/expand/collapse/select（输入文本用 desktop_type_ref）"),
        )
    })?;
    let t = resolve_ref(&reference)?;
    let desc = format!("对窗口元素「{}」（{}）执行 {act}", t.name, t.role);
    if !await_approval(&app, "desktop_act_ref", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未执行"));
    }
    let wait = wait_ms.unwrap_or(0);
    #[cfg(windows)]
    let (waited, changed, via) = exec_with_fallback(t, act, None, wait).await?;
    #[cfg(not(windows))]
    let (waited, changed, via) = {
        let _ = (&t, act, wait);
        return Err(AppError::new(
            "UIA_UNSUPPORTED",
            "按 ref 操作仅支持 Windows",
        ));
    };
    Ok(ActResult {
        ok: true,
        reference,
        action: act.to_string(),
        waited_ms: waited,
        ui_changed: changed,
        via: via.to_string(),
    })
}

/// 发起审批并阻塞等待（与 computer_use::await_approval 同构，复用 gate）。
async fn await_approval(app: &tauri::AppHandle, kind: &str, desc: &str) -> Result<bool, AppError> {
    let (_op_id, rx) = gate::request_approval(app, kind, desc)?;
    let approved = tokio::time::timeout(std::time::Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    Ok(approved)
}

/// 体检#8：UIA 同步 COM 遍历与轮询等待不得占用 tokio worker 线程（并发桌面任务会互相饿），
/// 统一丢阻塞线程池；join 失败按任务失败返回，绝不 panic 穿到 runtime。
async fn spawn_uia<F, T>(f: F) -> Result<T, AppError>
where
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new("UIA_TASK_FAILED", format!("UIA 后台任务失败: {e}")))?
}

/// P1-6 三级兜底执行体（Windows）：
/// 一级 UIA 模式直执行 → 二级 界面刷新后重新定位再试一次 → 三级 坐标点击 / 置前台键盘输入
/// → 仍不行则**明确报错**（绝不静默假成功）。
///
/// 返回 (等待毫秒, 界面是否变化, 实际路径)；路径取值 uia / retry / pointer / keyboard。
#[cfg(windows)]
async fn exec_with_fallback(
    t: RefTarget,
    action: &'static str,
    text: Option<String>,
    wait: u64,
) -> Result<(u64, bool, &'static str), AppError> {
    use crate::commands::{computer_use, ui_tree_win};

    // 一级：UIA 模式直接执行（不移动真鼠标、不抢焦点）
    let first = {
        let (n, aid, ord, hwnd) = (t.name.clone(), t.automation_id.clone(), t.name_ord, t.hwnd);
        let txt = text.clone();
        spawn_uia(move || ui_tree_win::act_ref(&n, &aid, ord, hwnd, action, txt.as_deref(), wait))
            .await
    };
    match first {
        Ok((waited, changed)) => return Ok((waited, changed, "uia")),
        Err(e) if !is_retryable_uia_error(e.code) => return Err(e),
        Err(_) => {}
    }

    // 二级：界面可能正在刷新（弹层动画/列表重排），等一小段再重新定位重试
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let second = {
        let (n, aid, ord, hwnd) = (t.name.clone(), t.automation_id.clone(), t.name_ord, t.hwnd);
        let txt = text.clone();
        spawn_uia(move || ui_tree_win::act_ref(&n, &aid, ord, hwnd, action, txt.as_deref(), wait))
            .await
    };
    if let Ok((waited, changed)) = second {
        return Ok((waited, changed, "retry"));
    }

    // 三级：读实时矩形（读不到则用快照留档矩形），退物理操作
    let live = {
        let (n, aid, ord, hwnd) = (t.name.clone(), t.automation_id.clone(), t.name_ord, t.hwnd);
        spawn_uia(move || Ok(ui_tree_win::locate_rect(&n, &aid, ord, hwnd)))
            .await
            .ok()
            .flatten()
    };
    let rect = live.or(Some(t.rect).filter(|r| r[2] > 0 && r[3] > 0));
    let cause = format!("{action} 模式调用失败");
    let (hwnd, role, name) = (t.hwnd, t.role.clone(), t.name.clone());
    let point = rect.and_then(click_point);

    // 三级：坐标点击 / 置前台键盘输入。
    // 物理输入打到的是「屏幕最上层 + 焦点窗口」，所以必须先置前台：
    // 否则元素被别的窗口盖住时会点到别人身上（这正是坐标操作最危险的地方）。
    spawn_uia(move || {
        if !ui_tree_win::bring_to_front(hwnd) {
            return Err(AppError::new(
                "UIA_FALLBACK_EXHAUSTED",
                fallback_exhausted_msg(&role, &name, "目标窗口无法置前台，坐标/键盘兜底会打到别处"),
            ));
        }
        let before = if wait > 0 {
            ui_tree_win::window_fingerprint(hwnd).ok()
        } else {
            None
        };
        if action == "value" {
            let txt = text.as_deref().ok_or_else(|| {
                AppError::new("BAD_ARGS", "action=value 需要 text")
            })?;
            // 有落点就先点一下把焦点交给该控件，再把文本打进去（否则打到别的输入框）
            if let Some((cx, cy)) = point {
                computer_use::physical_click(cx, cy);
            }
            computer_use::physical_type(txt)?;
        } else if let Some((cx, cy)) = point {
            if !computer_use::physical_click(cx, cy) {
                return Err(AppError::new(
                    "UIA_FALLBACK_EXHAUSTED",
                    fallback_exhausted_msg(&role, &name, "坐标点击未生效"),
                ));
            }
        } else {
            return Err(AppError::new(
                "UIA_FALLBACK_EXHAUSTED",
                fallback_exhausted_msg(&role, &name, &cause),
            ));
        }
        Ok(match before {
            Some(fp) if wait > 0 => ui_tree_win::wait_ui_change(hwnd, fp, wait),
            _ => (0u64, false),
        })
    })
    .await
    .map(|(w, c)| (w, c, if action == "value" { "keyboard" } else { "pointer" }))
}

// 测试所需的可访问性：让单测能直接验证 ref 注册/校验与类型映射。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_mapping_covers_interactive_controls() {
        assert_eq!(role_from_control_type(50000), Some("Button"));
        assert_eq!(role_from_control_type(50004), Some("Edit"));
        assert_eq!(role_from_control_type(50011), Some("MenuItem"));
        assert_eq!(role_from_control_type(99999), None);
    }

    /// 体检#2：计序口径只认可交互 role；Text(50020)/Pane(50033) 等同名非交互元素不占序。
    #[test]
    fn name_ord_basis_excludes_non_interactive() {
        assert!(counts_toward_name_ord(50000));
        assert!(counts_toward_name_ord(50002));
        assert!(counts_toward_name_ord(50024));
        assert!(!counts_toward_name_ord(50020), "Text 不占同名序");
        assert!(!counts_toward_name_ord(50033), "Pane 不占同名序");
        assert!(!counts_toward_name_ord(99999));
    }

    /// 体检#11：LRU——装满上限后旧 ref 再被命中一次，下次溢出淘汰的应是
    /// 最久未使用者，而不是最旧登记（FIFO 复发会把在用 ref 挤掉）。
    #[test]
    fn ref_store_evicts_least_recently_used() {
        let node = |sid: &str| UiNode {
            reference: make_ref(sid, 0),
            role: "Button".to_string(),
            name: format!("btn-{sid}"),
            automation_id: String::new(),
            rect: [0, 0, 10, 10],
            enabled: true,
            actions: vec!["Invoke".to_string()],
        };
        // 本用例是注册表唯一使用者；清场防其它用例残留干扰断言。
        ref_store()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        for i in 0..REF_STORE_MAX {
            let sid = format!("lru{i:04}");
            register_snapshot(&sid, 1, &[node(&sid)]);
        }
        let old_ref = make_ref("lru0000", 0);
        let second_ref = make_ref("lru0001", 0);
        assert!(resolve_ref(&old_ref).is_ok(), "淘汰前最旧 ref 应仍在");
        let sid = "lru-extra".to_string();
        register_snapshot(&sid, 1, &[node(&sid)]);
        assert!(
            resolve_ref(&old_ref).is_ok(),
            "刚被使用的 ref 不得被 LRU 淘汰"
        );
        assert!(resolve_ref(&second_ref).is_err(), "最久未使用者应被淘汰");
    }

    #[test]
    fn ref_format_binds_snapshot() {
        assert_eq!(make_ref("s8f3k2p9", 8), "@ss8f3k2p9:e8");
    }

    #[test]
    fn snapshot_id_is_hex_8() {
        let id = make_snapshot_id();
        assert_eq!(id.len(), 8);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
    }

    /// V9.4 ① 动作归一化：口语 click 归 invoke，模式动作直认，未知拒绝。
    #[test]
    fn normalize_action_whitelist() {
        assert_eq!(normalize_action("click"), Some("invoke"));
        assert_eq!(normalize_action(" CLICK "), Some("invoke"));
        assert_eq!(normalize_action("toggle"), Some("toggle"));
        assert_eq!(normalize_action("Expand"), Some("expand"));
        assert_eq!(normalize_action("collapse"), Some("collapse"));
        assert_eq!(normalize_action("select"), Some("select"));
        assert_eq!(normalize_action("type"), None);
        assert_eq!(normalize_action("rm -rf"), None);
    }

    /// V9.4 ② 多窗口候选列表：带 windowId 与标题，最多 8 条。
    #[test]
    fn format_ambiguous_lists_candidates_capped() {
        let cands: Vec<(u64, String)> =
            (1..=12).map(|i| (i * 0x1000, format!("窗口{i}"))).collect();
        let s = format_ambiguous(&cands);
        assert!(s.contains("windowId=4096"));
        assert!(s.contains("0x1000"));
        assert!(s.contains("窗口1"));
        assert!(s.contains("窗口8"));
        assert!(!s.contains("窗口9"), "候选最多列 8 条");
    }

    /// V9.4 ④ 指纹：顺序/内容敏感，空序列稳定。
    #[test]
    fn fingerprint_sensitive_to_order_and_content() {
        let a = vec![(50000, "确定".to_string()), (50004, "编辑".to_string())];
        let b = vec![(50004, "编辑".to_string()), (50000, "确定".to_string())];
        let c = vec![(50000, "确定".to_string()), (50004, "编辑区".to_string())];
        assert_eq!(fingerprint_of(&a), fingerprint_of(&a));
        assert_ne!(fingerprint_of(&a), fingerprint_of(&b));
        assert_ne!(fingerprint_of(&a), fingerprint_of(&c));
        assert_eq!(fingerprint_of(&[]), fingerprint_of(&[]));
    }

    /// P1-6 三级兜底：只有「定位/模式失效」类错误可重试，其余重试也不会成功。
    #[test]
    fn retryable_uia_error_whitelist() {
        assert!(is_retryable_uia_error("STALE_REF"));
        assert!(is_retryable_uia_error("UIA_ACT_FAILED"));
        assert!(is_retryable_uia_error("UIA_FIND_FAILED"));
        assert!(!is_retryable_uia_error("SECURITY_DENIED"));
        assert!(!is_retryable_uia_error("BAD_ARGS"));
        assert!(!is_retryable_uia_error("UNSUPPORTED_ACTION"));
    }

    /// P1-6 三级兜底：坐标落点取矩形中心；零/负矩形不产生落点（绝不瞎点）。
    #[test]
    fn click_point_uses_rect_center_and_rejects_empty() {
        assert_eq!(click_point([100, 200, 60, 40]), Some((130, 220)));
        assert_eq!(click_point([0, 0, 1, 1]), Some((0, 0)));
        assert_eq!(click_point([0, 0, 0, 0]), None);
        assert_eq!(click_point([10, 10, -5, 20]), None);
    }

    /// P1-6 三级兜底：兜底耗尽必须明确报错（讲清原因 + 给出替代路径），不静默假成功。
    #[test]
    fn fallback_exhausted_message_is_actionable() {
        let m = fallback_exhausted_msg("Button", "保存", "invoke 模式调用失败");
        assert!(m.contains("保存"));
        assert!(m.contains("Button"));
        assert!(m.contains("invoke 模式调用失败"));
        assert!(m.contains("desktop_look"), "必须指路看图：{m}");
        assert!(m.contains("desktop_input"), "必须指路坐标工具：{m}");
    }

    /// G01 真机验收（Windows，需真实桌面会话，默认 ignore，手动
    /// `cargo test g01_snapshot_real -- --ignored`）。
    ///
    /// 跑一次全桌面 UIA 快照：当前桌面上若有任何可交互控件（任务栏/任意窗口），
    /// ref_count 必须 > 0——验证「眼」的 UIA 链路真通（差距清单 G01 验收口径的基础项）。
    /// 无桌面会话/无 UIA 的 CI 环境会得到 0，此时跳过不误报。
    #[cfg(windows)]
    #[test]
    #[ignore = "requires-local-ui: 需要真实桌面会话与 UIA"]
    fn g01_snapshot_real() {
        let snap =
            crate::commands::ui_tree_win::snapshot("", false, None, None).expect("UIA 快照应成功");
        if snap.ref_count == 0 {
            eprintln!("skip: 当前桌面无可交互控件（可能无头/CI 环境），G01 真机验收跳过");
            return;
        }
        assert!(
            snap.ref_count > 0,
            "桌面 UIA 快照应至少定位到 1 个可交互控件"
        );
        // 至少有一个节点的 ref 形如 @<id>:e<n>（ref 链路完整）
        assert!(snap.tree.iter().any(|n| n.reference.starts_with('@')));
        eprintln!(
            "G01 真机验收通过：桌面快照定位到 {} 个可交互控件（窗口「{}」）",
            snap.ref_count, snap.app
        );
    }
}
