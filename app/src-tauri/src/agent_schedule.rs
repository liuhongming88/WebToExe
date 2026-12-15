//! 用户级主动执行（对照 OpenClaw cron / hooks / webhook：让智能体能定时执行任务并主动推送）。
//!
//! 能力闭环：**定时任务 + webhook 本地触发 + 主动推送**。
//!   - 定时任务：简化 cron 表达式（`every:30s` 相对间隔 / `daily:HH:MM` 按 UTC），
//!     到点由后台调度循环 emit `agent-schedule:fire` 给前端，前端调总控派发执行。
//!   - webhook：127.0.0.1 专用端口（默认 8797，被占则顺延到 8801）POST `/hook/:taskId` 触发同款 fire。
//!     只绑本机回环（不是外部暴露），是「本地 HTTP 触发入口」，安全面可控。
//!   - 主动推送：执行结果经 IPC `schedule_note` 回写状态，前端日志 + toast 回推。
//!
//! 安全红线：`security.ts` 把「计划任务 / 服务持久化」列为高危。因此本模块设
//! **显式授权门**——全局开关 `enabled_global` 默认 `false`，前端开启时必须弹确认
//! （`security.request`），绝不让「提示词自觉」成为唯一防线。调度器 / webhook 只在
//! 授权后运转；未授权时 `is_due` 一律不触发。
//!
//! 与 `memory.rs` / `personality.rs` 同款建模：`app_data_root` 下落地 JSON，损坏当空。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Emitter;

/// 调度循环 tick 间隔（秒）：每 10 秒扫一次任务表，到点且未跑过的任务触发。
const TICK_SECS: u64 = 10;
/// webhook 监听端口（127.0.0.1）。8787~8791 归网关、8792~8796 归视频接口/OpenMotion，
/// 这里用 8797 起的一段，避免与已占用端口冲突；被占则顺延，全部占用才放弃。
pub const WEBHOOK_PORT: u16 = 8797;

/// webhook 端口扫描上限（含）。
pub const WEBHOOK_MAX_PORT: u16 = 8801;

/// 单条用户级主动任务。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTask {
    pub id: String,
    pub name: String,
    /// 调度表达式：`every:30s` / `every:5m` / `every:1h` / `daily:HH:MM`（本地时区）
    /// / `weekly:<day>,<HH:MM>`（day 0-6，0=周日）/ `cron:<分 时 日 月 周>`（5 字段，支持 * */n a-b a,b）
    pub schedule: String,
    /// 到点要执行的指令（prompt 类型：交给前端总控派发；tool 类型：直调工具）
    pub prompt: String,
    /// 可选目标 agent / 技能（空 = 默认总控）
    #[serde(default)]
    pub target: String,
    /// 执行方式：`prompt`（模型回合，默认）/ `tool`（直接调一个工具，不走模型）
    #[serde(default = "default_run_type")]
    pub run_type: String,
    /// tool 直调的工具名（run_type=tool 时使用）
    #[serde(default)]
    pub tool_name: String,
    /// tool 直调的入参（JSON 对象字符串，run_type=tool 时使用）
    #[serde(default)]
    pub tool_input: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 上次触发时间（unix 秒，0 = 从未）
    #[serde(default)]
    pub last_run_at: u64,
    /// 上次执行结果（ok / error:...）
    #[serde(default)]
    pub last_status: String,
    #[serde(default)]
    pub run_count: u64,
}

fn default_true() -> bool {
    true
}

fn default_run_type() -> String {
    "prompt".to_string()
}

/// 持久化容器：全局授权开关 + 任务表。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleStore {
    /// 显式授权门：默认 false，前端须经 security.request 确认才置 true。
    #[serde(default)]
    pub enabled_global: bool,
    #[serde(default)]
    pub tasks: Vec<ScheduleTask>,
}

impl Default for ScheduleStore {
    fn default() -> Self {
        ScheduleStore { enabled_global: false, tasks: Vec::new() }
    }
}

fn schedule_file() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("agent_schedule.json")
}

fn load_store() -> ScheduleStore {
    let Ok(raw) = std::fs::read_to_string(schedule_file()) else {
        return ScheduleStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_store(store: &ScheduleStore) -> Result<(), AppError> {
    let dir = schedule_file();
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let raw = serde_json::to_string_pretty(store)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&dir, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
}

// ---------------------------------------------------------------------------
// 执行历史（每任务最近 50 条，落盘 agent_schedule_history.json）
// ---------------------------------------------------------------------------

/// 单条执行历史。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleHistoryEntry {
    pub id: String,
    pub at: u64,
    pub ok: bool,
    pub summary: String,
    pub ms: u64,
}

/// 每任务历史上限。
pub const HISTORY_LIMIT: usize = 50;

fn history_file() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("agent_schedule_history.json")
}

fn load_history() -> Vec<ScheduleHistoryEntry> {
    let Ok(raw) = std::fs::read_to_string(history_file()) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_history(history: &[ScheduleHistoryEntry]) -> Result<(), AppError> {
    let dir = history_file();
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let raw = serde_json::to_string_pretty(history)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&dir, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// 追加一条历史（每任务截断到 HISTORY_LIMIT，异常不阻断写状态）。
fn push_history(entry: ScheduleHistoryEntry) {
    let mut history = load_history();
    history.push(entry);
    let mut count = std::collections::HashMap::<String, usize>::new();
    history.retain(|h| {
        let c = count.entry(h.id.clone()).or_insert(0);
        *c += 1;
        *c <= HISTORY_LIMIT
    });
    let _ = save_history(&history);
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 纯逻辑（可单测，不触盘）：简化 cron 解析 + 到期判定
// ---------------------------------------------------------------------------

/// 解析 `every:30s` / `every:5m` / `every:1h` → 间隔秒数。
pub(crate) fn parse_duration(raw: &str) -> Option<u64> {
    let raw = raw.trim();
    let (num, unit) = raw.split_at(raw.len().saturating_sub(1));
    let n: u64 = num.trim().parse().ok()?;
    if n == 0 {
        return None;
    }
    match unit.to_ascii_lowercase().as_str() {
        "s" => Some(n),
        "m" => Some(n.saturating_mul(60)),
        "h" => Some(n.saturating_mul(3600)),
        "d" => Some(n.saturating_mul(86400)),
        _ => None,
    }
}

/// 解析 `HH:MM`（0-23 / 0-59）→ 当天分钟数。
pub(crate) fn parse_hhmm(raw: &str) -> Option<(u64, u64)> {
    let mut parts = raw.trim().split(':');
    let h: u64 = parts.next()?.trim().parse().ok()?;
    let m: u64 = parts.next()?.trim().parse().ok()?;
    if h > 23 || m > 59 || parts.next().is_some() {
        return None;
    }
    Some((h, m))
}

/// 到期判定（纯函数）：任务是否应在 `now_secs` 触发。
///
/// 语义（与 OpenClaw cron 对齐的简化版）：
///   - `every:N`：距上次触发 ≥ N 秒（从未触发 → 立即）。
///   - `daily:HH:MM`：**本地时区**今天已过该时刻，且今天尚未触发过。
///   - 全局授权未开 / 任务停用 / 表达式非法 → 一律不触发。
pub(crate) fn schedule_is_due(
    enabled_global: bool,
    enabled_task: bool,
    schedule: &str,
    now_secs: u64,
    last_run: Option<u64>,
) -> bool {
    if !enabled_global || !enabled_task {
        return false;
    }
    let s = schedule.trim();
    if let Some(rest) = s.strip_prefix("every:") {
        match parse_duration(rest) {
            Some(interval) => last_run.map_or(true, |l| now_secs >= l.saturating_add(interval)),
            None => false,
        }
    } else if let Some(rest) = s.strip_prefix("daily:") {
        match parse_hhmm(rest) {
            Some((hh, mm)) => {
                let offset = local_utc_offset_secs(now_secs);
                daily_due_pure(now_secs, last_run, offset, hh, mm)
            }
            None => false,
        }
    } else if let Some(rest) = s.strip_prefix("weekly:") {
        match parse_weekly(rest) {
            Some((day, hh, mm)) => {
                let offset = local_utc_offset_secs(now_secs);
                weekly_due_pure(now_secs, last_run, offset, day, hh, mm)
            }
            None => false,
        }
    } else if let Some(rest) = s.strip_prefix("cron:") {
        let offset = local_utc_offset_secs(now_secs);
        cron_due_pure(now_secs, last_run, offset, rest)
    } else {
        false
    }
}

/// 纯 daily 判定（offset 参数化，可单测）：本地时区已过 HH:MM 且今天未跑过。
/// `offset_secs` = 本地 UTC 偏移（东八区 +28800；UTC 0）。`last_run` 转本地天序号判断「今天」。
pub(crate) fn daily_due_pure(
    now_secs: u64,
    last_run: Option<u64>,
    offset_secs: i64,
    hh: u64,
    mm: u64,
) -> bool {
    let (today, now_min) = local_day_and_min(now_secs, offset_secs);
    let target = hh * 60 + mm;
    let ran_today = last_run.map_or(false, |l| {
        let (lday, _) = local_day_and_min(l, offset_secs);
        lday == today
    });
    now_min >= target && !ran_today
}

/// 把 unix 秒 + UTC 偏移换算成本地「天序号 + 当天分钟数」（纯，可单测）。
pub(crate) fn local_day_and_min(now_secs: u64, offset_secs: i64) -> (u64, u64) {
    let shifted = now_secs as i64 + offset_secs;
    let day = shifted.div_euclid(86400) as u64;
    let min = (shifted.rem_euclid(86400) / 60) as u64;
    (day, min)
}

/// 本地时区 UTC 偏移（秒）：`GetLocalTime` 取本地墙上时间重建「伪 unix」，减真实 unix。
/// 中国无夏令时，偏移恒定；跨 DST 边界的 1 小时误差仅影响「今天已跑」判定的边界，可接受。
#[cfg(windows)]
fn local_utc_offset_secs(now_secs: u64) -> i64 {
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut st = std::mem::MaybeUninit::<windows_sys::Win32::Foundation::SYSTEMTIME>::zeroed();
    unsafe {
        GetLocalTime(st.as_mut_ptr());
        let s = st.assume_init();
        let pseudo = days_from_civil(s.wYear as i64, s.wMonth as i64, s.wDay as i64) * 86400
            + (s.wHour as i64) * 3600
            + (s.wMinute as i64) * 60
            + (s.wSecond as i64);
        pseudo - now_secs as i64
    }
}

#[cfg(not(windows))]
fn local_utc_offset_secs(_now_secs: u64) -> i64 {
    0
}

/// 公历 → 天数序号（Howard Hinnant 算法，`civil_from_days` 的逆；quota.rs 已有正向）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 天数序号 → 公历（Howard Hinnant `civil_from_days`；配合 `days_from_civil` 使用）。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

/// 本地时间成分（纯，可单测）：年 月 日 时 分 星期(0=周日)。
pub(crate) fn local_components(now_secs: u64, offset_secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let shifted = now_secs as i64 + offset_secs;
    let day = shifted.div_euclid(86400);
    let sec = shifted.rem_euclid(86400);
    let (y, m, d) = civil_from_days(day);
    let hh = (sec / 3600) as u32;
    let mm = ((sec % 3600) / 60) as u32;
    let wd = ((day.rem_euclid(7) + 4) % 7) as u32; // 1970-01-01=周四
    (y, m, d, hh, mm, wd)
}

// ---------------------------------------------------------------------------
// cron 5 字段（* */n a-b a,b,c）+ weekly 触发器：纯函数，可单测
// ---------------------------------------------------------------------------

/// cron 字段集（每字段为已展开的合法值集合）。
#[derive(Debug, Default, Clone)]
pub(crate) struct CronFields {
    pub min: Vec<u32>,
    pub hour: Vec<u32>,
    pub dom: Vec<u32>,
    pub mon: Vec<u32>,
    pub dow: Vec<u32>,
}

/// 解析 cron 单字段：支持 `*`、`*/n`、`a-b`、`a,b,c`（含组合）。
fn cron_field(s: &str, lo: u32, hi: u32) -> Option<Vec<u32>> {
    let mut set = std::collections::BTreeSet::new();
    for seg in s.split(',') {
        let mut step = 1u32;
        let mut range = seg;
        if let Some(idx) = range.find('/') {
            step = range[idx + 1..].parse::<u32>().ok()?.max(1u32);
            range = &range[..idx];
        }
        if range == "*" {
            let mut v = lo;
            while v <= hi {
                set.insert(v);
                v = v.saturating_add(step);
            }
        } else if let Some(idx) = range.find('-') {
            let a: u32 = range[..idx].parse().ok()?;
            let b: u32 = range[idx + 1..].parse().ok()?;
            if a > b {
                return None;
            }
            let mut v = a;
            while v <= b {
                set.insert(v);
                v = v.saturating_add(step);
            }
        } else {
            let v: u32 = range.parse().ok()?;
            set.insert(v);
        }
    }
    Some(set.into_iter().collect())
}

/// 解析 cron 5 字段表达式（分 时 日 月 周），非法返回 None。
pub(crate) fn parse_cron(expr: &str) -> Option<CronFields> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    Some(CronFields {
        min: cron_field(parts[0], 0, 59)?,
        hour: cron_field(parts[1], 0, 23)?,
        dom: cron_field(parts[2], 1, 31)?,
        mon: cron_field(parts[3], 1, 12)?,
        dow: cron_field(parts[4], 0, 6)?,
    })
}

/// 解析 `weekly:<day>,<HH:MM>`（day 0-6，0=周日）→ (day, hh, mm)。
pub(crate) fn parse_weekly(raw: &str) -> Option<(u32, u64, u64)> {
    let (day_s, at) = raw.split_once(',')?;
    let day: u32 = day_s.trim().parse().ok()?;
    if day > 6 {
        return None;
    }
    let (h, m) = parse_hhmm(at)?;
    Some((day, h, m))
}

/// cron 到期判定（纯函数）：当前本地分钟命中 cron 表达式，且本分钟未触发过。
/// dom 与 dow 取「与」（严格，避免意外多触发；与 scheduler.mjs 语义一致）。
pub(crate) fn cron_due_pure(
    now_secs: u64,
    last_run: Option<u64>,
    offset_secs: i64,
    expr: &str,
) -> bool {
    let Some(f) = parse_cron(expr) else {
        return false;
    };
    let (y, m, d, hh, mm, wd) = local_components(now_secs, offset_secs);
    if !f.min.contains(&mm) || !f.hour.contains(&hh) || !f.dom.contains(&d)
        || !f.mon.contains(&m) || !f.dow.contains(&wd)
    {
        return false;
    }
    match last_run {
        Some(l) => {
            let (ly, lm, ld, lh, lmin, _) = local_components(l, offset_secs);
            (y, m, d, hh, mm) != (ly, lm, ld, lh, lmin)
        }
        None => true,
    }
}

/// weekly 到期判定（纯函数）：本地今天星期==day 且已过 HH:MM 且今天未触发过。
pub(crate) fn weekly_due_pure(
    now_secs: u64,
    last_run: Option<u64>,
    offset_secs: i64,
    day: u32,
    hh: u64,
    mm: u64,
) -> bool {
    let (y, m, d, hh2, mm2, wd) = local_components(now_secs, offset_secs);
    if wd != day {
        return false;
    }
    let target = hh * 60 + mm;
    let now_min = hh2 as u64 * 60 + mm2 as u64;
    if now_min < target {
        return false;
    }
    match last_run {
        Some(l) => {
            let (ly, lm, ld, _, _, _) = local_components(l, offset_secs);
            (y, m, d) != (ly, lm, ld)
        }
        None => true,
    }
}

// ---------------------------------------------------------------------------
// IPC：任务增删改查 + 授权门 + 立即触发 + 执行回执
// ---------------------------------------------------------------------------

/// schedule_state() -> { enabledGlobal, tasks }（授权门状态 + 任务表）
#[tauri::command]
pub async fn schedule_state() -> Result<ScheduleStore, AppError> {
    Ok(load_store())
}

/// schedule_save_task(task)：新建/覆盖一条任务（保存前不校验授权，只存配置）。
#[tauri::command]
pub async fn schedule_save_task(task: ScheduleTask) -> Result<ScheduleStore, AppError> {
    let mut store = load_store();
    if let Some(t) = store.tasks.iter_mut().find(|t| t.id == task.id) {
        *t = task;
    } else {
        store.tasks.push(task);
    }
    save_store(&store)?;
    Ok(store)
}

/// schedule_delete_task(id)：删除任务。
#[tauri::command]
pub async fn schedule_delete_task(id: String) -> Result<ScheduleStore, AppError> {
    let mut store = load_store();
    store.tasks.retain(|t| t.id != id);
    save_store(&store)?;
    Ok(store)
}

/// schedule_set_global(enabled)：**显式授权门**。前端必须先过 security.request 确认，
/// 这里只做持久化（真正的防线在 security 弹窗 + 本模块 `enabled_global` 门禁）。
#[tauri::command]
pub async fn schedule_set_global(enabled: bool) -> Result<bool, AppError> {
    let mut store = load_store();
    store.enabled_global = enabled;
    save_store(&store)?;
    Ok(enabled)
}

/// schedule_trigger(id)：立即触发一条任务（手动/调试），不受调度窗口约束。
#[tauri::command]
pub async fn schedule_trigger(id: String) -> Result<(), AppError> {
    let store = load_store();
    let Some(task) = store.tasks.iter().find(|t| t.id == id) else {
        return Err(AppError::internal().with_detail(format!("任务不存在：{id}")));
    };
    emit_fire(task.clone());
    Ok(())
}

/// schedule_note(id, ok, summary)：前端执行完回写状态（主动推送闭环）+ 记录历史。
#[tauri::command]
pub async fn schedule_note(id: String, ok: bool, summary: String) -> Result<(), AppError> {
    let mut store = load_store();
    if let Some(t) = store.tasks.iter_mut().find(|t| t.id == id) {
        t.last_status = if ok {
            "ok".to_string()
        } else {
            format!("error:{}", summary.chars().take(160).collect::<String>())
        };
        save_store(&store)?;
    }
    push_history(ScheduleHistoryEntry {
        id: id.clone(),
        at: now_secs(),
        ok,
        summary: summary.chars().take(200).collect::<String>(),
        ms: 0,
    });
    Ok(())
}

/// schedule_history(id, n)：读某任务执行历史（最多 n 条，每任务 50 条）。
#[tauri::command]
pub async fn schedule_history(id: String, n: usize) -> Result<Vec<ScheduleHistoryEntry>, AppError> {
    let history = load_history();
    let mut rows: Vec<ScheduleHistoryEntry> = history
        .into_iter()
        .filter(|h| h.id == id)
        .rev()
        .take(n.clamp(1, HISTORY_LIMIT))
        .collect();
    rows.reverse();
    Ok(rows)
}

// ---------------------------------------------------------------------------
// 调度循环 + webhook（启动时由 lib.rs setup 调用）
// ---------------------------------------------------------------------------

/// fire 事件载荷（emit 给前端）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirePayload {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub target: String,
    pub run_type: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub tool_input: String,
}

fn emit_fire(task: ScheduleTask) {
    let payload = FirePayload {
        id: task.id.clone(),
        name: task.name,
        prompt: task.prompt,
        target: task.target,
        run_type: if task.run_type.is_empty() { "prompt".into() } else { task.run_type },
        tool_name: task.tool_name,
        tool_input: task.tool_input,
    };
    let Some(app) = crate::app_handle() else {
        return;
    };
    let _ = app.emit("agent-schedule:fire", &payload);
}

/// 启动后台调度循环：每 TICK_SECS 扫任务表，到点且授权 → emit fire。
pub fn start_scheduler() {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(TICK_SECS)).await;
            let mut store = load_store();
            if !store.enabled_global {
                continue;
            }
            let now = now_secs();
            let mut fired: Vec<ScheduleTask> = Vec::new();
            for task in store.tasks.iter_mut() {
                let last = if task.last_run_at == 0 { None } else { Some(task.last_run_at) };
                if schedule_is_due(store.enabled_global, task.enabled, &task.schedule, now, last) {
                    task.last_run_at = now;
                    task.run_count += 1;
                    fired.push(task.clone());
                }
            }
            if !fired.is_empty() {
                let _ = save_store(&store);
                for t in fired {
                    emit_fire(t);
                }
            }
        }
    });
}

/// 启动 webhook 触发入口：127.0.0.1:8792，POST /hook/:taskId → emit fire。
/// 仅绑本机回环（非外部暴露）；端口被占则放弃（webhook 是增强，不阻断）。
pub fn start_webhook() {
    use axum::extract::Path;
    use axum::routing::post;
    use axum::{Json, Router};
    use serde_json::Value;

    tauri::async_runtime::spawn(async move {
        let router = Router::new().route(
            "/hook/:task_id",
            post(|Path(task_id): Path<String>, _: Json<Value>| async move {
                let store = load_store();
                if !store.enabled_global {
                    return (axum::http::StatusCode::FORBIDDEN, "未授权：主动执行已关闭");
                }
                match store.tasks.iter().find(|t| t.id == task_id) {
                    Some(task) if task.enabled => {
                        emit_fire(task.clone());
                        (axum::http::StatusCode::ACCEPTED, "accepted")
                    }
                    Some(_) => (axum::http::StatusCode::CONFLICT, "任务已停用"),
                    None => (axum::http::StatusCode::NOT_FOUND, "任务不存在"),
                }
            }),
        );
        // 依次尝试 WEBHOOK_PORT..=WEBHOOK_MAX_PORT，避开被其它本地服务占用的端口。
        for port in WEBHOOK_PORT..=WEBHOOK_MAX_PORT {
            match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                Ok(listener) => {
                    eprintln!("[agent-schedule] webhook 触发入口已启动：127.0.0.1:{port}/hook/:taskId");
                    let _ = axum::serve(listener, router).await;
                    return;
                }
                Err(e) => {
                    eprintln!("[agent-schedule] webhook 端口 {port} 被占，尝试下一个：{e}");
                }
            }
        }
        eprintln!(
            "[agent-schedule] webhook 端口 {WEBHOOK_PORT}~{WEBHOOK_MAX_PORT} 均被占，放弃启动"
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_duration_supports_s_m_h_d() {
        assert_eq!(parse_duration("30s"), Some(30));
        assert_eq!(parse_duration("5m"), Some(300));
        assert_eq!(parse_duration("1h"), Some(3600));
        assert_eq!(parse_duration("2d"), Some(172800));
        assert_eq!(parse_duration("0s"), None);
        assert_eq!(parse_duration("x"), None);
        assert_eq!(parse_duration(""), None);
    }

    #[test]
    fn parse_hhmm_checks_range() {
        assert_eq!(parse_hhmm("09:30"), Some((9, 30)));
        assert_eq!(parse_hhmm("23:59"), Some((23, 59)));
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("09:60"), None);
        assert_eq!(parse_hhmm("9:3"), Some((9, 3)));
        assert_eq!(parse_hhmm("09:30:00"), None);
    }

    #[test]
    fn every_due_by_relative_interval() {
        // 未授权 / 停用 → 永不触发
        assert!(!schedule_is_due(false, true, "every:30s", 1000, None));
        assert!(!schedule_is_due(true, false, "every:30s", 1000, None));
        // 从未触发 → 立即；距上次 < 间隔 → 不触发；≥ 间隔 → 触发
        assert!(schedule_is_due(true, true, "every:30s", 1000, None));
        assert!(!schedule_is_due(true, true, "every:30s", 1000, Some(990)));
        assert!(schedule_is_due(true, true, "every:30s", 1000, Some(970)));
        // 非法表达式 → 不触发
        assert!(!schedule_is_due(true, true, "every:", 1000, None));
        assert!(!schedule_is_due(true, true, "foo", 1000, None));
    }

    #[test]
    fn daily_due_by_utc_offset_zero() {
        // offset=0（UTC 等价）：当天 09:30，now = 第 2 天 10:00 → 触发（未跑过）
        let base = 86400 + 10 * 3600; // 第 2 天 10:00 UTC
        assert!(daily_due_pure(base, None, 0, 9, 30));
        // 当天已跑过 → 不再触发
        assert!(!daily_due_pure(base, Some(base - 3600), 0, 9, 30));
        // now 未到 09:30（如 09:00）→ 不触发
        assert!(!daily_due_pure(86400 + 9 * 3600, None, 0, 9, 30));
        // 跨天：昨天跑过，今天 10:00 已到点 → 触发
        assert!(daily_due_pure(base, Some(3600), 0, 9, 30));
    }

    #[test]
    fn daily_due_local_east8_offset() {
        // 东八区 offset=+28800：now = 第 2 天 10:00 UTC → 本地 18:00。
        let now = 86400 + 10 * 3600;
        // 本地 17:30 已过 → 触发
        assert!(daily_due_pure(now, None, 28800, 17, 30));
        // 本地 19:00 未到 → 不触发
        assert!(!daily_due_pure(now, None, 28800, 19, 0));
        // 昨天本地跑过（now-3600 仍在本地今天 17:00，同一天）→ 今天已跑过，不重复触发
        assert!(!daily_due_pure(now, Some(now - 3600), 28800, 17, 30));
        // 昨天本地 18:05 跑过（now-86400+300 → 本地昨天 18:05），今天 17:30 未跑 → 触发
        assert!(daily_due_pure(now, Some(now - 86400 + 300), 28800, 17, 30));
    }

    #[test]
    fn local_day_and_min_shifts_by_offset() {
        // UTC 第 2 天 10:00 → 东八区本地 18:00，同一本地日
        let (day, min) = local_day_and_min(86400 + 10 * 3600, 28800);
        assert_eq!(day, 1); // 第 1 天起始 0；本地 18:00 仍在第 1 天
        assert_eq!(min, 18 * 60);
        // 负偏移（西五区）：UTC 第 2 天 02:00 → 本地第 1 天 21:00
        let (day2, min2) = local_day_and_min(86400 + 2 * 3600, -5 * 3600);
        assert_eq!(day2, 0);
        assert_eq!(min2, 21 * 60);
    }

    #[test]
    fn local_utc_offset_is_within_reasonable_range() {
        // GetLocalTime 重建「伪 unix」- 真实 unix 的差应落在全球时区范围内
        // （[-12h, +14h]），任何时区机器都过，绝不环境耦合（P-9）。
        let off = local_utc_offset_secs(now_secs());
        assert!(off >= -12 * 3600 && off <= 14 * 3600, "offset={off}s");
    }

    #[test]
    fn parse_cron_accepts_5_fields_with_ranges() {
        let all = parse_cron("* * * * *").unwrap();
        assert_eq!(all.min.len(), 60);
        assert_eq!(all.hour.len(), 24);
        assert_eq!(all.dom.len(), 31);
        assert_eq!(all.mon.len(), 12);
        assert_eq!(all.dow.len(), 7);
        let step = parse_cron("*/30 * * * *").unwrap();
        assert_eq!(step.min, vec![0, 30]);
        let workday = parse_cron("0 18 * * 1-5").unwrap();
        assert_eq!(workday.hour, vec![18]);
        assert_eq!(workday.dow, vec![1, 2, 3, 4, 5]);
        let combo = parse_cron("0,30 9-10 * * *").unwrap();
        assert_eq!(combo.min, vec![0, 30]);
        assert_eq!(combo.hour, vec![9, 10]);
        assert!(parse_cron("0 18 * *").is_none()); // 4 字段非法
        assert!(parse_cron("a b c d e").is_none());
        assert!(parse_cron("").is_none());
    }

    #[test]
    fn cron_due_by_local_minute() {
        // offset=0：1970-01-01（周四）00:00 UTC。
        assert!(cron_due_pure(0, None, 0, "* * * * *")); // 每分命中，未跑过
        assert!(!cron_due_pure(0, Some(0), 0, "* * * * *")); // 同一分钟已跑过
        assert!(cron_due_pure(60, None, 0, "* * * * *")); // 下一分钟
        assert!(!cron_due_pure(60, None, 0, "5 * * * *")); // 分钟 1 不命中 5
        // 18:00 整命中 0 18 * * *
        assert!(cron_due_pure(18 * 3600, None, 0, "0 18 * * *"));
        // 1970-01-05（周一）09:00 命中周一
        let mon9 = 4 * 86400 + 9 * 3600;
        assert!(cron_due_pure(mon9, None, 0, "0 9 * * 1"));
        assert!(!cron_due_pure(mon9, None, 0, "0 9 * * 2")); // 周二不命中周一
        // 非法表达式 → 不触发
        assert!(!cron_due_pure(0, None, 0, "bad"));
    }

    #[test]
    fn parse_weekly_accepts_day_and_at() {
        assert_eq!(parse_weekly("1,09:30"), Some((1, 9, 30)));
        assert_eq!(parse_weekly("0,23:59"), Some((0, 23, 59)));
        assert!(parse_weekly("7,09:00").is_none()); // day > 6
        assert!(parse_weekly("1").is_none()); // 缺 at
        assert!(parse_weekly("x,09:00").is_none());
        assert!(parse_weekly("1,24:00").is_none());
    }

    #[test]
    fn weekly_due_by_local_weekday() {
        // offset=0：1970-01-05（周一）09:00。
        let mon9 = 4 * 86400 + 9 * 3600;
        assert!(weekly_due_pure(mon9, None, 0, 1, 9, 0)); // 周一 09:00 命中
        assert!(!weekly_due_pure(mon9, None, 0, 2, 9, 0)); // 非周一不命中
        assert!(!weekly_due_pure(mon9, None, 0, 1, 10, 0)); // 09:00 未到 10:00
        assert!(!weekly_due_pure(mon9, Some(mon9 - 3600), 0, 1, 9, 0)); // 今天已跑过
        // 上周一跑过（7 天前）→ 本周一未跑 → 触发（用更大的周一基准避免 u64 下溢）
        let mon9b = 25 * 86400 + 9 * 3600; // 1970-01-26（周一）09:00
        assert!(weekly_due_pure(mon9b, Some(mon9b - 7 * 86400), 0, 1, 9, 0));
    }

    #[test]
    fn schedule_is_due_handles_new_prefixes_gracefully() {
        // 非法 cron / weekly 表达式 → 不触发（解析失败，时区无关）
        assert!(!schedule_is_due(true, true, "cron:bad expr", 0, None));
        assert!(!schedule_is_due(true, true, "weekly:x,y", 0, None));
        // 未授权 / 停用 → 即使 cron 命中也不触发
        assert!(!schedule_is_due(false, true, "cron:* * * * *", 0, None));
        assert!(!schedule_is_due(true, false, "cron:* * * * *", 0, None));
    }
}
