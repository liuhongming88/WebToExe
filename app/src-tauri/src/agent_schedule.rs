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
    /// 补跑次数：应用关闭/关机期间错过、重新启动后补跑过的累计次数
    #[serde(default)]
    pub missed_count: u64,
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

/// 原子落盘：先写同目录临时文件再 rename 覆盖。
///
/// 直接 `fs::write` 一旦在写入中途崩溃 / 断电 / 被杀进程，磁盘上会留下半截 JSON，
/// 下次 `load_store` 解析失败就退化成「任务表全丢」。磁盘满时抛出错误，由调用方
/// 决定「不派发」而不是「派发了却没记住」。
fn write_atomic(path: &std::path::Path, raw: &str) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("{}.{stamp}.tmp", std::process::id()));
    std::fs::write(&tmp, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        AppError::internal().with_detail(e.to_string())
    })
}

fn load_store() -> ScheduleStore {
    let path = schedule_file();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return ScheduleStore::default();
    };
    match serde_json::from_str::<ScheduleStore>(&raw) {
        Ok(s) => s,
        Err(e) => {
            // 损坏不能静默当空：留一份原始档供人工恢复，同时把原因打到 stderr
            let bak = path.with_extension("corrupt.json");
            let _ = std::fs::copy(&path, &bak);
            eprintln!(
                "[agent-schedule] 任务表解析失败，原始档已备份到 {}：{e}",
                bak.display()
            );
            ScheduleStore::default()
        }
    }
}

fn save_store(store: &ScheduleStore) -> Result<(), AppError> {
    let raw = serde_json::to_string_pretty(store)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    write_atomic(&schedule_file(), &raw)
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
    let raw = serde_json::to_string_pretty(history)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    write_atomic(&history_file(), &raw)
}

/// 每任务只保留**最新** `HISTORY_LIMIT` 条（纯函数，可单测）。
///
/// 旧实现是从最旧开始数并保留前 50 条，于是第 51 条新记录追加在末尾、计数 51 被删掉——
/// 之后每条新历史都因同样原因被丢弃，历史永久停在「最早 50 条」，与「最近 50 条」正好相反。
pub(crate) fn trim_history(mut history: Vec<ScheduleHistoryEntry>) -> Vec<ScheduleHistoryEntry> {
    let mut count = std::collections::HashMap::<String, usize>::new();
    history.reverse();
    history.retain(|h| {
        let c = count.entry(h.id.clone()).or_insert(0);
        *c += 1;
        *c <= HISTORY_LIMIT
    });
    history.reverse();
    history
}

/// 追加一条历史（每任务只保留最新 HISTORY_LIMIT 条，异常不阻断写状态）。
fn push_history(entry: ScheduleHistoryEntry) {
    let mut history = load_history();
    history.push(entry);
    let history = trim_history(history);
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
///
/// **禁止用字节切片取单位**：`split_at(len - 1)` 的 `len` 是字节数，遇到多字节字符
/// （`every:1天`、`every:1🙂`）会在字符中间切开而 panic，直接打死整个调度后台任务
/// （该任务无自动重启）。这里按字符后缀剥离，任何非法/非 ASCII 输入只返回 `None`。
pub(crate) fn parse_duration(raw: &str) -> Option<u64> {
    let raw = raw.trim().to_ascii_lowercase();
    let (num, mult) = if let Some(n) = raw.strip_suffix('s') {
        (n, 1)
    } else if let Some(n) = raw.strip_suffix('m') {
        (n, 60)
    } else if let Some(n) = raw.strip_suffix('h') {
        (n, 3600)
    } else if let Some(n) = raw.strip_suffix('d') {
        (n, 86400)
    } else {
        return None;
    };
    let n: u64 = num.trim().parse().ok()?;
    if n == 0 {
        return None;
    }
    Some(n.saturating_mul(mult))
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
///
/// 两条硬要求（都是真能打死调度线程的静默 bug）：
///   ① 显式值/范围端点必须落在 `lo..=hi` 内，否则 `cron:61 * * * *` 这类表达式会被
///      「解析成功」但永不匹配，用户只看到任务长期不跑；
///   ② 步进必须用 `checked_add`。旧实现用 `saturating_add`，当 `v` 到达 `u32::MAX`
///      时加法饱和回自身，`while v <= b` 永不退出 —— `0-4294967295/4294967295`
///      会让整个调度后台线程死循环（比 panic 更难发现）。
fn cron_field(s: &str, lo: u32, hi: u32) -> Option<Vec<u32>> {
    let mut set = std::collections::BTreeSet::new();
    for seg in s.split(',') {
        if seg.is_empty() {
            return None;
        }
        let mut step = 1u32;
        let mut range = seg;
        if let Some(idx) = range.find('/') {
            let step_raw = range[idx + 1..].trim();
            step = step_raw.parse::<u32>().ok()?;
            // `*/0` 属于非法输入，不能悄悄降级成「每分钟」
            if step == 0 {
                return None;
            }
            range = &range[..idx];
        }
        if range == "*" {
            let mut v = lo;
            while v <= hi {
                set.insert(v);
                match v.checked_add(step) {
                    Some(next) => v = next,
                    None => break,
                }
            }
        } else if let Some(idx) = range.find('-') {
            let a: u32 = range[..idx].trim().parse().ok()?;
            let b: u32 = range[idx + 1..].trim().parse().ok()?;
            if a > b || a < lo || b > hi {
                return None;
            }
            let mut v = a;
            while v <= b {
                set.insert(v);
                match v.checked_add(step) {
                    Some(next) => v = next,
                    None => break,
                }
            }
        } else {
            let v: u32 = range.trim().parse().ok()?;
            if v < lo || v > hi {
                return None;
            }
            set.insert(v);
        }
    }
    if set.is_empty() {
        return None;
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

/// **唯一权威校验入口**：保存任务 / 手动触发 / 从磁盘加载后复核都走这里。
///
/// 为什么必须放在后端：前端只做字符集正则，`daily:25:00`、`weekly:1,99:99`、
/// `cron:61 * * * *` 都能通过「保存成功」，然后解析失败永不匹配 —— 用户看到的是
/// 「保存成功、任务长期不跑」，几乎无法自查。
pub(crate) fn validate_schedule(schedule: &str) -> Result<(), String> {
    let s = schedule.trim();
    if s.is_empty() {
        return Err("调度表达式不能为空".to_string());
    }
    if let Some(rest) = s.strip_prefix("every:") {
        return match parse_duration(rest) {
            Some(n) if n > 0 => Ok(()),
            _ => Err(
                "every 间隔非法：须为 every:30s / every:5m / every:1h / every:2d，且数值 > 0"
                    .to_string(),
            ),
        };
    }
    if let Some(rest) = s.strip_prefix("daily:") {
        return match parse_hhmm(rest) {
            Some(_) => Ok(()),
            None => Err("daily 时刻非法：须为 daily:HH:MM（小时 0-23、分钟 0-59）".to_string()),
        };
    }
    if let Some(rest) = s.strip_prefix("weekly:") {
        return match parse_weekly(rest) {
            Some(_) => Ok(()),
            None => Err("weekly 非法：须为 weekly:<0-6>,<HH:MM>（0=周日，时刻 0-23:0-59）".to_string()),
        };
    }
    if let Some(rest) = s.strip_prefix("cron:") {
        return match parse_cron(rest) {
            Some(_) => Ok(()),
            None => Err(
                "cron 非法：须为 5 字段（分 时 日 月 周），支持 * / */n / a-b / a,b 且数值不越界"
                    .to_string(),
            ),
        };
    }
    Err("调度表达式须以 every: / daily: / weekly: / cron: 开头".to_string())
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
// 补跑：离线窗口内是否错过计划点（纯函数，可单测）
//
// 语义：应用退出/关机期间没人唤醒调度器，这些「错过」在下次启动时补跑一次，
// 并计入 task.missed_count。日历类规则（daily/weekly/cron）只补一次，不按天补齐
// （与 L7 kernel 的 scheduler 口径一致：不假装关机期间真的执行过）。
// ---------------------------------------------------------------------------

/// 心跳文件：记录调度器最后一次存活时间，用于判断离线窗口。
fn heartbeat_file() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("agent_schedule_heartbeat.json")
}

/// 读上次存活时间（0 = 从未记录）。
fn load_last_seen() -> u64 {
    let Ok(raw) = std::fs::read_to_string(heartbeat_file()) else {
        return 0;
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("lastSeenAt").and_then(|x| x.as_u64()))
        .unwrap_or(0)
}

/// 写上次存活时间（失败不阻断调度）。
fn save_last_seen(now: u64) {
    let path = heartbeat_file();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = serde_json::json!({ "lastSeenAt": now });
    if let Ok(raw) = serde_json::to_string_pretty(&body) {
        let _ = std::fs::write(&path, raw);
    }
}

/// 本地天序号对应 0 点（本地时间）的 unix 秒。
fn local_day_start_unix(day: u64, offset_secs: i64) -> i64 {
    day as i64 * 86400 - offset_secs
}

/// 判断日历类计划点是否落在 `(gap_start, gap_end]` 内（纯函数）。
/// `day_filter`：`Some(wd)` = 仅匹配该星期（weekly）；`None` = 每天。
fn calendar_hit(
    gap_start: u64,
    gap_end: u64,
    offset_secs: i64,
    day_filter: Option<u32>,
    hh: u64,
    mm: u64,
) -> bool {
    let (d0, _) = local_day_and_min(gap_start, offset_secs);
    let (d1, _) = local_day_and_min(gap_end, offset_secs);
    if d1 < d0 {
        return false;
    }
    // 窗口超过 400 天就不再逐天扫描（防长循环），直接判「错过」：
    // 宁可多补跑一次，也不能因为窗口太长而静默漏判。
    if d1 > d0.saturating_add(400) {
        return true;
    }
    for day in d0..=d1 {
        if let Some(want) = day_filter {
            let wd = ((day as i64).rem_euclid(7) + 4) % 7; // 1970-01-01 = 周四
            if wd as u32 != want {
                continue;
            }
        }
        let at = local_day_start_unix(day, offset_secs) + (hh * 3600 + mm * 60) as i64;
        if at > gap_start as i64 && at <= gap_end as i64 {
            return true;
        }
    }
    false
}

/// cron 计划点是否落在离线窗口内（纯函数）：逐天匹配 日/月/周，再逐 时×分 比对窗口。
fn cron_gap_hit(gap_start: u64, gap_end: u64, offset_secs: i64, expr: &str) -> bool {
    let Some(f) = parse_cron(expr) else {
        return false;
    };
    let (d0, _) = local_day_and_min(gap_start, offset_secs);
    let (d1, _) = local_day_and_min(gap_end, offset_secs);
    if d1 < d0 {
        return false;
    }
    // 同上：超长窗口直接判「错过」，不因扫描上限而漏判（例如 2 月 29 日这类稀有规则）
    if d1 > d0.saturating_add(366) {
        return true;
    }
    for day in d0..=d1 {
        let (_, mon, dom) = civil_from_days(day as i64);
        let wd = (((day as i64).rem_euclid(7) + 4) % 7) as u32;
        if !f.mon.contains(&mon) || !f.dom.contains(&dom) || !f.dow.contains(&wd) {
            continue;
        }
        let base = local_day_start_unix(day, offset_secs);
        for h in &f.hour {
            for m in &f.min {
                let at = base + (*h as i64) * 3600 + (*m as i64) * 60;
                if at > gap_start as i64 && at <= gap_end as i64 {
                    return true;
                }
            }
        }
    }
    false
}

/// 判断离线窗口 `(gap_start, gap_end]` 内是否至少有一个计划触发点（纯函数，可单测）。
/// 非法表达式 / 空窗口 → false。
pub(crate) fn missed_in_gap(
    schedule: &str,
    gap_start: u64,
    gap_end: u64,
    offset_secs: i64,
) -> bool {
    if gap_end <= gap_start {
        return false;
    }
    let s = schedule.trim();
    if let Some(rest) = s.strip_prefix("every:") {
        return match parse_duration(rest) {
            Some(interval) => gap_end.saturating_sub(gap_start) >= interval,
            None => false,
        };
    }
    if let Some(rest) = s.strip_prefix("daily:") {
        return match parse_hhmm(rest) {
            Some((hh, mm)) => calendar_hit(gap_start, gap_end, offset_secs, None, hh, mm),
            None => false,
        };
    }
    if let Some(rest) = s.strip_prefix("weekly:") {
        return match parse_weekly(rest) {
            Some((day, hh, mm)) => calendar_hit(gap_start, gap_end, offset_secs, Some(day), hh, mm),
            None => false,
        };
    }
    if let Some(rest) = s.strip_prefix("cron:") {
        return cron_gap_hit(gap_start, gap_end, offset_secs, rest);
    }
    false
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
///
/// 两条硬约束：
///   ① **只覆盖配置字段**。旧实现 `*t = task` 整对象替换：前端打开编辑窗口期间任务若刚跑过，
///      点保存就会把 `lastRunAt / runCount / missedCount` 回滚成旧值（daily 当天重复触发）。
///   ② 保存前必须过 `validate_schedule` + tool 入参校验，绝不落一份「保存成功但永不触发」的配置。
#[tauri::command]
pub async fn schedule_save_task(task: ScheduleTask) -> Result<ScheduleStore, AppError> {
    validate_schedule(&task.schedule).map_err(|m| AppError::new("SCHEDULE_INVALID", m))?;
    let run_type = if task.run_type.trim().is_empty() {
        "prompt".to_string()
    } else {
        task.run_type.trim().to_string()
    };
    if run_type == "tool" {
        if task.tool_name.trim().is_empty() {
            return Err(AppError::new("SCHEDULE_INVALID", "tool 类型任务必须填工具名"));
        }
        if !task.tool_input.trim().is_empty() {
            let v: serde_json::Value = serde_json::from_str(&task.tool_input).map_err(|e| {
                AppError::new("SCHEDULE_INVALID", format!("工具入参不是合法 JSON：{e}"))
            })?;
            if !v.is_object() {
                return Err(AppError::new(
                    "SCHEDULE_INVALID",
                    "工具入参必须是 JSON 对象，如 {\"path\":\"src\"}",
                ));
            }
        }
    }
    let mut store = load_store();
    let mut next = task;
    if let Some(t) = store.tasks.iter_mut().find(|t| t.id == next.id) {
        t.name = next.name;
        t.schedule = next.schedule;
        t.prompt = next.prompt;
        t.target = next.target;
        t.run_type = next.run_type;
        t.tool_name = next.tool_name;
        t.tool_input = next.tool_input;
        t.enabled = next.enabled;
    } else {
        // 新任务的运行统计一律从零开始，不接受前端传入的历史值
        next.last_run_at = 0;
        next.last_status = String::new();
        next.run_count = 0;
        next.missed_count = 0;
        store.tasks.push(next);
    }
    save_store(&store)?;
    Ok(store)
}

/// schedule_set_enabled(id, enabled)：单独改启用状态。
/// 为「停用/启用」整对象保存会把运行统计覆盖回旧值，所以单开一条只碰 enabled 的命令。
#[tauri::command]
pub async fn schedule_set_enabled(id: String, enabled: bool) -> Result<ScheduleStore, AppError> {
    let mut store = load_store();
    let Some(t) = store.tasks.iter_mut().find(|t| t.id == id) else {
        return Err(AppError::internal().with_detail(format!("任务不存在：{id}")));
    };
    t.enabled = enabled;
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
    validate_schedule(&task.schedule)
        .map_err(|m| AppError::new("SCHEDULE_INVALID", format!("任务配置无效，已拒绝触发：{m}")))?;
    deliver_fire(task.clone(), false, 0);
    Ok(())
}

/// schedule_note(id, ok, summary, runId?, status?)：前端执行完回写状态 + 记录历史。
/// `runId` 用于从待执行队列里确认移除（at-least-once：执行前崩溃则下次启动重放）；
/// `status` 是执行语义（`ok` / `error:...` / `dispatched`）——「已被总控接管」不等于
/// 「执行成功」，前端必须能用 `dispatched` 如实标注，而不是冒充「上次成功」。
#[tauri::command]
pub async fn schedule_note(
    id: String,
    ok: bool,
    summary: String,
    run_id: Option<String>,
    status: Option<String>,
) -> Result<(), AppError> {
    let mut store = load_store();
    if let Some(t) = store.tasks.iter_mut().find(|t| t.id == id) {
        t.last_status = match status.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => {
                if ok {
                    "ok".to_string()
                } else {
                    format!("error:{}", summary.chars().take(160).collect::<String>())
                }
            }
        };
        save_store(&store)?;
    }
    if let Some(rid) = run_id.as_deref() {
        ack_pending(rid);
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
// 系统级守护（开机自启）
//
// 「调度器常驻」的最小可信实现：只写 `HKCU\...\Run`（当前用户、免管理员、可一键撤销），
// **不装服务、不写计划任务**（schtasks 在平台黑名单里）。开启前必须经前端
// `security.request` 显式确认——与 `enabled_global` 同一条安全红线。
// ---------------------------------------------------------------------------

/// 注册表启动项名称（删除时按它精确移除）。
pub const AUTOSTART_VALUE_NAME: &str = "WebToExeLhmAutostart";

const AUTOSTART_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// 开机自启状态（前端开关展示用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartState {
    /// 当前平台是否支持（非 Windows 一律 false）
    pub supported: bool,
    /// 是否已登记开机自启
    pub enabled: bool,
    /// 已登记的启动命令（未开启时为空）
    pub command: String,
    /// 当前可执行文件路径（供前端展示）
    pub exe_path: String,
    /// 已登记但指向的不是当前 exe（程序被移动/换安装目录）——UI 必须提示，不能谎报「已生效」
    pub stale: bool,
}

fn current_exe_path() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 开机启动命令：带引号（路径含空格）+ `--autostart` 标记。
fn autostart_command(exe: &str) -> String {
    format!("\"{exe}\" {AUTOSTART_FLAG}")
}

/// 自启标记参数：`autostart_command()` 写入注册表的命令行必须与这里保持一致。
pub const AUTOSTART_FLAG: &str = "--autostart";

/// 启动参数里是否带自启标记（纯函数，可单测）。
pub(crate) fn args_has_autostart<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter()
        .any(|a| a.trim().eq_ignore_ascii_case(AUTOSTART_FLAG))
}

/// 本次进程是否由「开机自启」拉起：是则窗口保持隐藏、只驻留托盘，不在前台弹窗。
pub fn launched_by_autostart() -> bool {
    args_has_autostart(std::env::args())
}

/// 已登记命令是否指向当前 exe（大小写不敏感：Windows 路径不区分大小写）。
fn autostart_stale(command: &str, exe: &str) -> bool {
    if command.trim().is_empty() || exe.trim().is_empty() {
        return false;
    }
    !command.to_ascii_lowercase().contains(&exe.to_ascii_lowercase())
}

/// ERROR_FILE_NOT_FOUND：注册表键/值本来就不存在，属于幂等成功。
#[cfg(windows)]
const REG_ERROR_FILE_NOT_FOUND: u32 = 2;

#[cfg(windows)]
fn autostart_read_named(value_name: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY_CURRENT_USER, KEY_READ,
    };
    let sub: Vec<u16> = AUTOSTART_RUN_KEY.encode_utf16().chain(std::iter::once(0)).collect();
    let name: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey: *mut core::ffi::c_void = core::ptr::null_mut();
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ, &mut hkey) };
    if rc != 0 {
        return None;
    }
    // 2048 个 UTF-16 足够放下「exe 路径 + 参数」；REG_SZ/REG_EXPAND_SZ 均可读。
    let mut buf = vec![0u16; 2048];
    let mut size = (buf.len() * std::mem::size_of::<u16>()) as u32;
    let mut ty: u32 = 0;
    let rc = unsafe {
        RegQueryValueExW(
            hkey,
            name.as_ptr(),
            std::ptr::null(),
            &mut ty,
            buf.as_mut_ptr() as *mut u8,
            &mut size,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if rc != 0 {
        return None;
    }
    let chars = ((size as usize) / std::mem::size_of::<u16>()).min(buf.len());
    let s = String::from_utf16_lossy(&buf[..chars]);
    Some(s.trim_end_matches('\0').trim().to_string())
}

#[cfg(windows)]
fn autostart_write_named(value_name: &str, cmd: &str) -> Result<(), AppError> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY_CURRENT_USER, KEY_WRITE, REG_SZ,
    };
    let sub: Vec<u16> = AUTOSTART_RUN_KEY.encode_utf16().chain(std::iter::once(0)).collect();
    let name: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
    // REG_SZ 的 cbData 必须含终止 NUL（MSDN），否则读回会截断/乱码。
    let data: Vec<u16> = cmd.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey: *mut core::ffi::c_void = core::ptr::null_mut();
    let mut disposition: u32 = 0;
    let rc = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            sub.as_ptr(),
            0,
            std::ptr::null(),
            0,
            KEY_WRITE,
            std::ptr::null(),
            &mut hkey,
            &mut disposition,
        )
    };
    if rc != 0 {
        return Err(AppError::new(
            "AUTOSTART_REG_OPEN",
            format!("打开注册表启动项失败（L{rc}）"),
        ));
    }
    let rc = unsafe {
        RegSetValueExW(
            hkey,
            name.as_ptr(),
            0,
            REG_SZ,
            data.as_ptr() as *const u8,
            (data.len() * std::mem::size_of::<u16>()) as u32,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if rc != 0 {
        return Err(AppError::new(
            "AUTOSTART_REG_WRITE",
            format!("写入开机启动项失败（L{rc}）"),
        ));
    }
    Ok(())
}

/// 删除启动项。只有 `ERROR_FILE_NOT_FOUND` 才算幂等成功；
/// 其它错误（如权限不足）必须上报——旧实现把任何打开失败都当成功，
/// 会出现「点了取消、UI 显示已取消、注册表里其实还在」的假成功。
#[cfg(windows)]
fn autostart_clear_named(value_name: &str) -> Result<(), AppError> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, HKEY_CURRENT_USER, KEY_WRITE,
    };
    let sub: Vec<u16> = AUTOSTART_RUN_KEY.encode_utf16().chain(std::iter::once(0)).collect();
    let name: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey: *mut core::ffi::c_void = core::ptr::null_mut();
    let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_WRITE, &mut hkey) };
    if rc != 0 {
        if rc == REG_ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        return Err(AppError::new(
            "AUTOSTART_REG_OPEN",
            format!("打开注册表启动项失败（L{rc}）"),
        ));
    }
    let rc = unsafe { RegDeleteValueW(hkey, name.as_ptr()) };
    unsafe { RegCloseKey(hkey) };
    // 2 = ERROR_FILE_NOT_FOUND：值本来就不存在，同样视为成功（幂等）
    if rc != 0 && rc != REG_ERROR_FILE_NOT_FOUND {
        return Err(AppError::new(
            "AUTOSTART_REG_DELETE",
            format!("移除开机启动项失败（L{rc}）"),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn autostart_read() -> Option<String> {
    autostart_read_named(AUTOSTART_VALUE_NAME)
}

#[cfg(windows)]
fn autostart_write(cmd: &str) -> Result<(), AppError> {
    autostart_write_named(AUTOSTART_VALUE_NAME, cmd)
}

#[cfg(windows)]
fn autostart_clear() -> Result<(), AppError> {
    autostart_clear_named(AUTOSTART_VALUE_NAME)
}

/// 组装自启状态（含 stale 判定），让 get / set 两条路径口径一致。
fn autostart_state_from(cur: Option<String>, exe_path: String) -> AutostartState {
    let stale = cur
        .as_deref()
        .map(|c| autostart_stale(c, &exe_path))
        .unwrap_or(false);
    AutostartState {
        supported: true,
        enabled: cur.is_some(),
        command: cur.unwrap_or_default(),
        exe_path,
        stale,
    }
}

/// schedule_autostart_get()：读开机自启状态。
#[tauri::command]
pub async fn schedule_autostart_get() -> Result<AutostartState, AppError> {
    let exe_path = current_exe_path();
    #[cfg(windows)]
    {
        Ok(autostart_state_from(autostart_read(), exe_path))
    }
    #[cfg(not(windows))]
    {
        Ok(AutostartState {
            supported: false,
            enabled: false,
            command: String::new(),
            exe_path,
            stale: false,
        })
    }
}

/// schedule_autostart_set(enabled)：**显式授权门**。前端必须先过 `security.request`
/// 确认（开机自启属于「服务持久化」红线），这里只做注册表读写。
#[tauri::command]
pub async fn schedule_autostart_set(enabled: bool) -> Result<AutostartState, AppError> {
    let exe_path = current_exe_path();
    #[cfg(windows)]
    {
        if enabled {
            if exe_path.is_empty() {
                return Err(AppError::new(
                    "AUTOSTART_NO_EXE",
                    "无法获取当前可执行文件路径，已取消登记",
                ));
            }
            let cmd = autostart_command(&exe_path);
            autostart_write(&cmd)?;
            // 写后读回校验：安全软件拦截 / 注册表重定向时，绝不向用户报告「已登记」
            let back = autostart_read();
            if back.as_deref() != Some(cmd.as_str()) {
                return Err(AppError::new(
                    "AUTOSTART_VERIFY_FAILED",
                    "写入了启动项但读回不一致（可能被安全软件拦截），请检查系统启动项",
                ));
            }
            return Ok(autostart_state_from(back, exe_path));
        }
        autostart_clear()?;
        let back = autostart_read();
        if back.is_some() {
            return Err(AppError::new(
                "AUTOSTART_VERIFY_FAILED",
                "已执行删除但启动项仍存在（可能被安全软件锁定），请手动检查系统启动项",
            ));
        }
        Ok(autostart_state_from(back, exe_path))
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err(AppError::new(
            "AUTOSTART_UNSUPPORTED",
            "当前平台不支持开机自启（仅 Windows）",
        ))
    }
}

// ---------------------------------------------------------------------------
// 调度循环 + webhook（启动时由 lib.rs setup 调用）
// ---------------------------------------------------------------------------

/// fire 事件载荷（emit 给前端）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirePayload {
    /// 本次执行唯一 ID：前端回执 `schedule_note` 时带上，用于从待执行队列确认移除
    #[serde(default)]
    pub run_id: String,
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub target: String,
    pub run_type: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub tool_input: String,
    /// 是否为「离线期间错过、启动后补跑」的触发
    #[serde(default)]
    pub missed: bool,
    /// 补跑时的离线时长（秒；正常到点为 0）
    #[serde(default)]
    pub gap_secs: u64,
}

// ---------------------------------------------------------------------------
// 待执行队列（落盘兜底）
//
// emit 是「尽力而为」：前端监听还没挂上、WebView 重载、事件被丢时，fire 会永久消失，
// 而任务的 lastRunAt/runCount 已经推进 —— 等于「没执行却记成执行过」。
// 因此每次交付都先落盘再 emit，前端启动时用 `schedule_pending_take` 兜底拉取，
// 执行完带 runId 回执 `schedule_note` 确认移除（at-least-once，宁可重放一次也不静默丢任务）。
// ---------------------------------------------------------------------------

/// 待执行条目 = fire 载荷（同一结构，避免两套字段漂移）。
pub type PendingRun = FirePayload;

/// 队列上限：前端长期不开也不至于无限增长（超限丢最旧的，保留最新）。
const PENDING_LIMIT: usize = 200;

fn pending_file() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("agent_schedule_pending.json")
}

fn load_pending() -> Vec<PendingRun> {
    let Ok(raw) = std::fs::read_to_string(pending_file()) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_pending(list: &[PendingRun]) -> Result<(), AppError> {
    let raw = serde_json::to_string_pretty(list)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    write_atomic(&pending_file(), &raw)
}

/// 限制队列长度（纯函数，可单测）：只保留最新 `PENDING_LIMIT` 条。
pub(crate) fn trim_pending(mut list: Vec<PendingRun>) -> Vec<PendingRun> {
    if list.len() > PENDING_LIMIT {
        let cut = list.len() - PENDING_LIMIT;
        list.drain(0..cut);
    }
    list
}

fn enqueue_pending(payload: &PendingRun) {
    let mut list = load_pending();
    list.push(payload.clone());
    let list = trim_pending(list);
    if let Err(e) = save_pending(&list) {
        eprintln!("[agent-schedule] 待执行队列落盘失败（本次仍会 emit，但崩溃后无法重放）：{e}");
    }
}

/// 前端回执后确认移除（幂等：不存在直接返回）。
pub(crate) fn ack_pending(run_id: &str) {
    let list = load_pending();
    if !list.iter().any(|p| p.run_id == run_id) {
        return;
    }
    let kept: Vec<PendingRun> = list.into_iter().filter(|p| p.run_id != run_id).collect();
    if let Err(e) = save_pending(&kept) {
        eprintln!("[agent-schedule] 待执行队列确认移除失败（下次启动可能重放一次）：{e}");
    }
}

/// schedule_pending_take()：前端启动时兜底拉取未确认的执行（不清空，靠回执移除）。
#[tauri::command]
pub async fn schedule_pending_take() -> Result<Vec<PendingRun>, AppError> {
    Ok(load_pending())
}

/// 前端监听就绪标记：补跑必须等它，否则启动瞬间的 fire 会打空。
static FRONTEND_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// schedule_frontend_ready()：前端 fire 监听挂好后调用（幂等）。
#[tauri::command]
pub async fn schedule_frontend_ready() -> Result<(), AppError> {
    FRONTEND_READY.store(true, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

/// 等前端就绪，最多 30 秒。超时也继续：待执行队列会兜底，不会丢任务。
async fn wait_frontend_ready() {
    for _ in 0..60 {
        if FRONTEND_READY.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    eprintln!("[agent-schedule] 等前端就绪超时 30s，继续启动（待执行队列兜底）");
}

/// 调度器单实例闸门：第二个进程只开窗口，不再跑第二个调度循环。
/// 没有它的话（开机自启 + 用户再手动打开），同一任务会被两个进程各触发一次，
/// 并且互相覆盖任务 JSON / 心跳文件。
#[cfg(windows)]
fn acquire_scheduler_lock() -> bool {
    use windows_sys::Win32::System::Threading::CreateMutexW;
    static HANDLE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    if HANDLE.get().is_some() {
        return true;
    }
    let name: Vec<u16> = "Local\\WebToExeLhmScheduler"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if h.is_null() {
        // 拿不到互斥量：宁可本进程继续跑（单实例是保护，不是功能），也不要彻底不调度
        return true;
    }
    // 183 = ERROR_ALREADY_EXISTS
    let already = unsafe { windows_sys::Win32::Foundation::GetLastError() } == 183;
    if already {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(h) };
        return false;
    }
    if HANDLE.set(h as usize).is_err() {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(h) };
        return false;
    }
    true
}

#[cfg(not(windows))]
fn acquire_scheduler_lock() -> bool {
    true
}

/// 退出时写一次心跳，让下次启动的「离线窗口」不被 60s 心跳间隔放大。
pub fn save_last_seen_now() {
    save_last_seen(now_secs());
}

/// runId 自增序号：前端按 runId 去重，同一秒内同一任务两次触发若撞 ID
/// 会让后者被当成重复而静默丢弃，所以必须保证唯一。
static RUN_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 交付一次触发：**先落待执行队列，再 emit**。
fn deliver_fire(task: ScheduleTask, missed: bool, gap_secs: u64) {
    let seq = RUN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let payload = FirePayload {
        run_id: format!("r_{}_{}_{}", now_secs(), seq, task.id),
        id: task.id.clone(),
        name: task.name,
        prompt: task.prompt,
        target: task.target,
        run_type: if task.run_type.is_empty() { "prompt".into() } else { task.run_type },
        tool_name: task.tool_name,
        tool_input: task.tool_input,
        missed,
        gap_secs,
    };
    enqueue_pending(&payload);
    let Some(app) = crate::app_handle() else {
        return;
    };
    let _ = app.emit("agent-schedule:fire", &payload);
}

/// 启动后台调度循环：每 TICK_SECS 扫任务表，到点且授权 → emit fire。
///
/// 新增「补跑」：启动时读心跳文件判断离线窗口，离线期间错过的任务补跑一次
/// （`missed=true`，计入 `missedCount`）；日历类只补一次，不按天补齐。
pub fn start_scheduler() {
    if !acquire_scheduler_lock() {
        eprintln!(
            "[agent-schedule] 已有实例持有调度器，本实例不再重复调度（单实例保护：避免同一任务双跑）"
        );
        return;
    }
    tauri::async_runtime::spawn(async move {
        // 等前端把 fire 监听挂上再补跑（超时也继续，待执行队列兜底）。
        wait_frontend_ready().await;
        let boot_now = now_secs();
        let last_seen = load_last_seen();
        let gap = boot_now.saturating_sub(last_seen);
        // 离线不足 3 个 tick 视为快速重启，不补跑（避免重复触发）。
        if last_seen > 0 && gap >= TICK_SECS * 3 {
            catch_up(last_seen, boot_now, gap);
        }
        save_last_seen(boot_now);
        let mut last_beat = boot_now;

        loop {
            tokio::time::sleep(std::time::Duration::from_secs(TICK_SECS)).await;
            let now = now_secs();
            let mut store = load_store();
            if store.enabled_global {
                let mut fired: Vec<(ScheduleTask, bool, u64)> = Vec::new();
                for task in store.tasks.iter_mut() {
                    let last = if task.last_run_at == 0 { None } else { Some(task.last_run_at) };
                    if schedule_is_due(store.enabled_global, task.enabled, &task.schedule, now, last)
                    {
                        task.last_run_at = now;
                        task.run_count += 1;
                        fired.push((task.clone(), false, 0));
                    }
                }
                if !fired.is_empty() {
                    // 落盘失败就不能派发：否则重启后会按旧 lastRunAt 再触发一次（重复执行）
                    match save_store(&store) {
                        Ok(()) => {
                            for (t, missed, gap_secs) in fired {
                                deliver_fire(t, missed, gap_secs);
                            }
                        }
                        Err(e) => eprintln!(
                            "[agent-schedule] 触发状态落盘失败，本轮不派发（避免重启后重复执行）：{e}"
                        ),
                    }
                }
            }
            // 心跳每 60 秒落盘一次，避免每 tick 写盘。
            if now.saturating_sub(last_beat) >= 60 {
                save_last_seen(now);
                last_beat = now;
            }
        }
    });
}

/// 离线补跑：对每条启用任务，判断 `(start, gap_end]` 内是否有错过的计划点，补跑一次。
fn catch_up(last_seen: u64, gap_end: u64, gap_secs: u64) {
    let store = load_store();
    if !store.enabled_global {
        return;
    }
    let mut store = store;
    let offset = local_utc_offset_secs(gap_end);
    let mut fired: Vec<(ScheduleTask, bool, u64)> = Vec::new();
    for task in store.tasks.iter_mut() {
        if !task.enabled {
            continue;
        }
        // 从未跑过的任务交给正常到期判定（首次到点即触发），不重复补跑。
        if task.last_run_at == 0 {
            continue;
        }
        let start = task.last_run_at.max(last_seen);
        if !missed_in_gap(&task.schedule, start, gap_end, offset) {
            continue;
        }
        task.last_run_at = gap_end;
        task.run_count += 1;
        task.missed_count += 1;
        fired.push((task.clone(), true, gap_secs));
    }
    if !fired.is_empty() {
        match save_store(&store) {
            Ok(()) => {
                for (t, missed, g) in fired {
                    deliver_fire(t, missed, g);
                }
            }
            Err(e) => eprintln!(
                "[agent-schedule] 补跑状态落盘失败，本轮不派发（避免重复补贴）：{e}"
            ),
        }
    }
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
                        deliver_fire(task.clone(), false, 0);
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

    /// 多字节字符绝不能 panic（旧实现 `split_at(len - 1)` 会切在字符中间，
    /// 真机表现为「调度后台任务无声退出、之后所有定时任务都不再触发」）。
    #[test]
    fn parse_duration_rejects_multibyte_without_panic() {
        assert_eq!(parse_duration("1天"), None);
        assert_eq!(parse_duration("1秒"), None);
        assert_eq!(parse_duration("1🙂"), None);
        assert_eq!(parse_duration("天"), None);
        // 后缀合法但数字部分含多字节字符 → 解析失败而非崩溃
        assert_eq!(parse_duration("🙂s"), None);
        assert_eq!(parse_duration("1🙂s"), None);
        // 大量前缀 + 多字节后缀（旧实现切片位置必然落在字符内部）
        assert_eq!(parse_duration("12345🚀"), None);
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

    // -----------------------------------------------------------------------
    // 补跑：离线窗口错过判定（offset=0，等价 UTC，保证跨机器可复现）
    // -----------------------------------------------------------------------

    #[test]
    fn missed_in_gap_every_needs_full_interval() {
        assert!(missed_in_gap("every:30s", 1_000, 1_040, 0));
        assert!(missed_in_gap("every:30s", 1_000, 1_030, 0));
        assert!(!missed_in_gap("every:30s", 1_000, 1_029, 0));
        // 空窗口 / 倒挂窗口 → 不算错过
        assert!(!missed_in_gap("every:30s", 1_000, 1_000, 0));
        assert!(!missed_in_gap("every:30s", 1_100, 1_000, 0));
        // 非法表达式
        assert!(!missed_in_gap("every:x", 0, 100_000, 0));
        assert!(!missed_in_gap("bogus", 0, 100_000, 0));
    }

    #[test]
    fn missed_in_gap_daily_hits_only_when_window_covers_hhmm() {
        let day = days_from_civil(2026, 1, 1) as u64;
        let at = day * 86_400 + 9 * 3600; // 本地 09:00（offset=0）
        assert!(missed_in_gap("daily:09:00", at - 60, at + 60, 0));
        assert!(missed_in_gap("daily:09:00", at - 60, at, 0));
        // 已过点之后再关机 → 不算错过
        assert!(!missed_in_gap("daily:09:00", at + 1, at + 3_600, 0));
        // 窗口只到 08:59 → 不算错过
        assert!(!missed_in_gap("daily:09:00", day * 86_400, at - 60, 0));
        // 跨天窗口覆盖次日 09:00 → 算错过
        assert!(missed_in_gap("daily:09:00", at + 60, at + 86_400 + 60, 0));
    }

    #[test]
    fn missed_in_gap_weekly_matches_weekday() {
        let day = days_from_civil(2026, 1, 1) as u64;
        let wd = ((day as i64).rem_euclid(7) + 4) % 7; // 1970-01-01 = 周四
        let at = day * 86_400 + 9 * 3600;
        let same = format!("weekly:{wd},09:00");
        let other = format!("weekly:{},09:00", (wd + 1) % 7);
        assert!(missed_in_gap(&same, at - 60, at + 60, 0));
        assert!(!missed_in_gap(&other, at - 60, at + 60, 0));
        // 跨一周窗口（7 天后同一星期的 09:00）→ 算错过
        assert!(missed_in_gap(&same, at + 60, at + 7 * 86_400 + 60, 0));
    }

    #[test]
    fn missed_in_gap_cron_matches_instant() {
        let day = days_from_civil(2026, 1, 1) as u64;
        let at = day * 86_400 + 9 * 3600;
        assert!(missed_in_gap("cron:0 9 * * *", at - 60, at + 60, 0));
        assert!(!missed_in_gap("cron:0 9 * * *", at + 60, at + 3_600, 0));
        // 非法 cron → 不补跑
        assert!(!missed_in_gap("cron:bad", 0, 100_000, 0));
        // 月份不匹配（1 月 1 日 vs 只在 7 月）→ 不算
        assert!(!missed_in_gap("cron:0 9 1 7 *", at - 60, at + 60, 0));
    }

    // -----------------------------------------------------------------------
    // 开机自启：注册表读写链路真机冒烟
    //
    // 用**独立测试值名**，不碰用户真实的 `WebToExeLhmAutostart`：旧实现直接读写真实值，
    // 测试与正在运行的应用会互相覆盖（应用显示「已登记」但实际被测试改掉）。
    // -----------------------------------------------------------------------

    #[cfg(windows)]
    const TEST_AUTOSTART_VALUE: &str = "WebToExeLhmAutostart__test";

    #[cfg(windows)]
    #[test]
    fn autostart_registry_roundtrip() {
        let _ = autostart_clear_named(TEST_AUTOSTART_VALUE);
        let cmd = autostart_command(r"C:\Program Files\WebToExe\WebToExe LHM.exe");
        autostart_write_named(TEST_AUTOSTART_VALUE, &cmd).expect("写 HKCU Run 测试值失败");
        let back = autostart_read_named(TEST_AUTOSTART_VALUE)
            .expect("读回失败：读链路断裂（会被误判为未登记）");
        assert_eq!(back, cmd, "读回被截断/变形：REG_SZ 的 cbData 必须含终止 NUL");
        autostart_clear_named(TEST_AUTOSTART_VALUE).expect("删除测试值失败");
        assert!(
            autostart_read_named(TEST_AUTOSTART_VALUE).is_none(),
            "删除后仍能读到测试值"
        );
        // 重复删除幂等（ERROR_FILE_NOT_FOUND 视为成功）
        autostart_clear_named(TEST_AUTOSTART_VALUE).expect("重复删除应幂等");
    }

    /// stale 判定：登记路径与当前 exe 不一致时必须报出来，不能谎报「已生效」。
    #[test]
    fn autostart_stale_detects_moved_exe() {        let exe = r"C:\Apps\WebToExe\app.exe";
        assert!(!autostart_stale(
            &autostart_command(exe),
            exe
        ));
        // 大小写不敏感（Windows 路径）
        assert!(!autostart_stale(
            r#""c:\apps\webtoexe\APP.EXE" --autostart"#,
            exe
        ));
        // 换安装目录 → stale
        assert!(autostart_stale(
            r#""D:\Old\app.exe" --autostart"#,
            exe
        ));
        // 空值不算 stale（未登记）
        assert!(!autostart_stale("", exe));
        assert!(!autostart_stale(&autostart_command(exe), ""));
    }

    /// 自启标记识别：写进注册表的命令行与启动判断必须用同一个常量，避免「登记了但认不出」。
    #[test]
    fn args_detect_autostart_flag() {
        let exe = r"C:\Apps\WebToExe\app.exe";
        // 真实自启命令行必须被识别（否则登录后仍会弹窗）
        let cmd = autostart_command(exe);
        let argv: Vec<String> = cmd
            .split('"')
            .filter(|s| !s.trim().is_empty())
            .flat_map(|s| s.split_whitespace())
            .map(|s| s.to_string())
            .collect();
        assert!(
            args_has_autostart(argv),
            "autostart_command 产出的参数必须能被 args_has_autostart 识别"
        );
        // 普通启动不静默
        assert!(!args_has_autostart(vec![exe.to_string()]));
        // 大小写/空白容错（Windows 命令行不区分大小写）
        assert!(args_has_autostart(vec!["--AUTOSTART".to_string()]));
        assert!(args_has_autostart(vec!["  --autostart ".to_string()]));
        assert!(!args_has_autostart(vec!["--autostart=1".to_string()]));
    }

    // -----------------------------------------------------------------------
    // cron 解析边界：越界必须拒绝，且极端步进不能被「饱和加法」卡成死循环
    // -----------------------------------------------------------------------

    #[test]
    fn parse_cron_rejects_out_of_range_values() {
        assert!(parse_cron("61 * * * *").is_none(), "分钟 61 越界");
        assert!(parse_cron("0 24 * * *").is_none(), "小时 24 越界");
        assert!(parse_cron("0 0 0 * *").is_none(), "日 0 越界");
        assert!(parse_cron("0 0 * 13 *").is_none(), "月 13 越界");
        assert!(parse_cron("0 0 * * 7").is_none(), "周 7 越界（本实现 0-6）");
        assert!(parse_cron("0-70 * * * *").is_none(), "范围端点越界");
        assert!(parse_cron("*/0 * * * *").is_none(), "步长 0 非法");
        assert!(parse_cron("0,,5 * * * *").is_none(), "空枚举段非法");
    }

    /// 旧实现用 `saturating_add`：`v` 到达 u32::MAX 时加法饱和回自身，循环永不退出。
    /// 这个用例本身就是「如果再次引入该写法会直接卡死测试进程」的护栏。
    #[test]
    fn parse_cron_huge_step_terminates() {
        assert!(parse_cron("0-4294967295/4294967295 * * * *").is_none());
        assert!(parse_cron("0-59/4294967295 * * * *").is_some());
        assert!(parse_cron("* * * * *").is_some());
    }

    // -----------------------------------------------------------------------
    // validate_schedule：后端唯一权威校验（保存 / 触发共用）
    // -----------------------------------------------------------------------

    #[test]
    fn validate_schedule_accepts_all_forms() {
        assert!(validate_schedule("every:30s").is_ok());
        assert!(validate_schedule("every:2d").is_ok());
        assert!(validate_schedule("daily:09:30").is_ok());
        assert!(validate_schedule("weekly:1,09:00").is_ok());
        assert!(validate_schedule("cron:0 18 * * 1-5").is_ok());
        assert!(validate_schedule("  cron:*/30 * * * *  ").is_ok());
    }

    #[test]
    fn validate_schedule_rejects_silently_dead_configs() {
        // 这些都能通过前端的字符集正则，解析失败后就是「永不触发」
        assert!(validate_schedule("daily:25:00").is_err());
        assert!(validate_schedule("weekly:1,99:99").is_err());
        assert!(validate_schedule("cron:61 * * * *").is_err());
        assert!(validate_schedule("cron:0 18 * *").is_err());
        assert!(validate_schedule("every:0s").is_err());
        assert!(validate_schedule("every:天").is_err());
        assert!(validate_schedule("").is_err());
        assert!(validate_schedule("bogus").is_err());
    }

    // -----------------------------------------------------------------------
    // 历史 / 待执行队列截断方向（保留最新，不是最早）
    // -----------------------------------------------------------------------

    fn hist_entry(id: &str, at: u64) -> ScheduleHistoryEntry {
        ScheduleHistoryEntry {
            id: id.to_string(),
            at,
            ok: true,
            summary: format!("run-{at}"),
            ms: 0,
        }
    }

    #[test]
    fn trim_history_keeps_newest_per_task() {
        // 同一任务插入 HISTORY_LIMIT + 3 条：必须保留最后 50 条（最新），
        // 旧实现从最旧开始数，会把新记录全删掉。
        let mut list: Vec<ScheduleHistoryEntry> = (0..HISTORY_LIMIT as u64 + 3)
            .map(|i| hist_entry("a", i))
            .collect();
        // 另一个任务只插 1 条，不能被一起清掉
        list.push(hist_entry("b", 999));
        let out = trim_history(list);
        let a: Vec<_> = out.iter().filter(|h| h.id == "a").collect();
        assert_eq!(a.len(), HISTORY_LIMIT, "每任务应保留 HISTORY_LIMIT 条");
        assert_eq!(a.first().unwrap().at, 3, "最旧的 3 条应被丢弃");
        assert_eq!(
            a.last().unwrap().at,
            HISTORY_LIMIT as u64 + 2,
            "最新一条必须保留"
        );
        assert_eq!(out.iter().filter(|h| h.id == "b").count(), 1);
    }

    fn pending_run(task_id: &str, seq: u64) -> PendingRun {
        PendingRun {
            run_id: format!("r_{seq}"),
            id: task_id.to_string(),
            name: task_id.to_string(),
            prompt: String::new(),
            target: String::new(),
            run_type: "prompt".to_string(),
            tool_name: String::new(),
            tool_input: String::new(),
            missed: false,
            gap_secs: 0,
        }
    }

    #[test]
    fn trim_pending_keeps_newest_and_caps_size() {
        let list: Vec<PendingRun> = (0..PENDING_LIMIT as u64 + 5)
            .map(|i| pending_run("a", i))
            .collect();
        let out = trim_pending(list);
        assert_eq!(out.len(), PENDING_LIMIT, "队列必须封顶");
        assert_eq!(out.first().unwrap().run_id, "r_5", "超限时丢最旧的");
        assert_eq!(
            out.last().unwrap().run_id,
            format!("r_{}", PENDING_LIMIT + 4)
        );
        // 未超限原样返回
        let small = vec![pending_run("a", 1)];
        assert_eq!(trim_pending(small).len(), 1);
    }

    // -----------------------------------------------------------------------
    // 补跑窗口超长：不能因为扫描上限而漏判
    // -----------------------------------------------------------------------

    #[test]
    fn missed_in_gap_long_window_does_not_miss() {
        let day = days_from_civil(2026, 1, 1) as u64;
        let start = day * 86_400;
        // 3 年窗口 + 只在 2 月 29 日触发的稀有规则：超限也必须判「错过」
        assert!(missed_in_gap("cron:0 9 29 2 *", start, start + 3 * 366 * 86_400, 0));
        assert!(missed_in_gap("daily:09:00", start, start + 500 * 86_400, 0));
    }
}
