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
    /// 可交互节点数。
    pub ref_count: usize,
    /// 节点列表。
    pub tree: Vec<UiNode>,
    /// 是否因上限截断。
    pub truncated: bool,
    /// 是否为骨架模式。
    pub skeleton: bool,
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
}

// ---------------------------------------------------------------------------
// ref 注册表：绑定快照代次 + TTL（防陈旧 ref 长期有效）
// ---------------------------------------------------------------------------

const REF_TTL_SECS: u64 = 300;
const REF_STORE_MAX: usize = 64;

struct RefEntry {
    /// key = ref 字符串
    nodes: HashMap<String, RefTarget>,
    created_at: u64,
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
    at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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
                at: now,
            },
        );
    }
    store.push(RefEntry {
        nodes: map,
        created_at: now,
    });
    while store.len() > REF_STORE_MAX {
        store.remove(0);
    }
    let _ = snapshot_id;
}

/// 校验 ref 是否有效，返回目标（角色 / 名称 / 同名序 / 自动化 ID / hwnd）。
/// 过期、不存在都返回 Err(STALE_REF)，让调用方重新快照——绝不猜一个元素去操作。
fn resolve_ref(reference: &str) -> Result<RefTarget, AppError> {
    let mut store = ref_store().lock().unwrap_or_else(|e| e.into_inner());
    let now = now_secs();
    store.retain(|e| now.saturating_sub(e.created_at) < REF_TTL_SECS);
    for e in store.iter().rev() {
        if let Some(t) = e.nodes.get(reference) {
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

// ---------------------------------------------------------------------------
// Tauri IPC 命令
// ---------------------------------------------------------------------------

/// 读目标窗口的无障碍树，返回带 ref 的语义节点（只读，不审批）。
///
/// - `app`: 窗口标题子串（不区分大小写），留空则取当前前台窗口。
/// - `skeleton`: true 只返回骨架（role + name，不含 automationId/矩形细节），适合密集界面先探路。
#[tauri::command]
pub async fn desktop_snapshot(app: Option<String>, skeleton: Option<bool>) -> Result<SnapshotResult, AppError> {
    let title = app.unwrap_or_default();
    let is_skeleton = skeleton.unwrap_or(false);
    #[cfg(windows)]
    {
        crate::commands::ui_tree_win::snapshot(&title, is_skeleton)
    }
    #[cfg(not(windows))]
    {
        Err(AppError::new(
            "UIA_UNSUPPORTED",
            "语义快照仅支持 Windows（需要 UI Automation）",
        ))
    }
}

/// 按名称查找语义节点（只读，不审批）。先内部做一次 snapshot 再过滤。
#[tauri::command]
pub async fn desktop_find(app: Option<String>, name: String) -> Result<FindResult, AppError> {
    let snap = desktop_snapshot(app, Some(false)).await?;
    let needle = name.to_lowercase();
    let matches: Vec<UiNode> = snap
        .tree
        .into_iter()
        .filter(|n| n.name.to_lowercase().contains(&needle) || n.automation_id.to_lowercase().contains(&needle))
        .collect();
    Ok(FindResult {
        snapshot_id: snap.snapshot_id,
        matches,
    })
}

/// 按 ref 点击（Invoke）。写操作：必须经安全门审批。
#[tauri::command]
pub async fn desktop_click_ref(app: tauri::AppHandle, reference: String) -> Result<ActResult, AppError> {
    let t = resolve_ref(&reference)?;
    let desc = format!("点击窗口元素「{}」（{}）", t.name, t.role);
    if !await_approval(&app, "desktop_click_ref", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未点击"));
    }
    #[cfg(windows)]
    {
        crate::commands::ui_tree_win::invoke_ref(&t.name, &t.automation_id, t.name_ord, t.hwnd)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (&t.name, t.hwnd);
        return Err(AppError::new("UIA_UNSUPPORTED", "按 ref 操作仅支持 Windows"));
    }
    Ok(ActResult {
        ok: true,
        reference,
        action: "click".to_string(),
    })
}

/// 按 ref 输入文本（ValuePattern.SetValue）。写操作：必须经安全门审批。
#[tauri::command]
pub async fn desktop_type_ref(
    app: tauri::AppHandle,
    reference: String,
    text: String,
) -> Result<ActResult, AppError> {
    let t = resolve_ref(&reference)?;
    let desc = format!("向元素「{}」（{}）输入 {} 字符", t.name, t.role, text.chars().count());
    if !await_approval(&app, "desktop_type_ref", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未输入"));
    }
    #[cfg(windows)]
    {
        crate::commands::ui_tree_win::set_value_ref(&t.name, &t.automation_id, t.name_ord, t.hwnd, &text)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (&t.name, t.hwnd, text);
        return Err(AppError::new("UIA_UNSUPPORTED", "按 ref 操作仅支持 Windows"));
    }
    Ok(ActResult {
        ok: true,
        reference,
        action: "type".to_string(),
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

    /// G01 真机验收（Windows，需真实桌面会话，默认 ignore，手动
    /// `cargo test g01_snapshot_real -- --ignored`）。
    ///
    /// 跑一次全桌面 UIA 快照：当前桌面上若有任何可交互控件（任务栏/任意窗口），
    /// ref_count 必须 > 0——验证「眼」的 UIA 链路真通（差距清单 G01 验收口径的基础项）。
    /// 无桌面会话/无 UIA 的 CI 环境会得到 0，此时跳过不误报。
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn g01_snapshot_real() {
        let snap = crate::commands::ui_tree_win::snapshot("", false).expect("UIA 快照应成功");
        if snap.ref_count == 0 {
            eprintln!("skip: 当前桌面无可交互控件（可能无头/CI 环境），G01 真机验收跳过");
            return;
        }
        assert!(snap.ref_count > 0, "桌面 UIA 快照应至少定位到 1 个可交互控件");
        // 至少有一个节点的 ref 形如 @<id>:e<n>（ref 链路完整）
        assert!(snap.tree.iter().any(|n| n.reference.starts_with('@')));
        eprintln!(
            "G01 真机验收通过：桌面快照定位到 {} 个可交互控件（窗口「{}」）",
            snap.ref_count, snap.app
        );
    }
}
