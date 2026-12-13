//! 额度内核 v2 · P0 地基（`quota_core`）
//!
//! 定位：把「额度」从一堆互不相干的计数器，变成**一本可持久化、可审计、两阶段结算的账本**。
//! 老模块（`gateway/quota.rs` 设备闸、`gateway/budget.rs` 渠道分表）继续存在，
//! v2 开启后由本模块统一记账，二者不再各记一套（灰度开关 `WTE_QUOTA_V2=1`）。
//!
//! ## 铁律（来自架构师裁决）
//! 1. 设备 10 万 Token 的口径是 **「平台每日赠送额度」**，不是"防滥用上限"——
//!    文案常量见 [`DEVICE_GRANT_LABEL`]；额度用完的提示语必须说"明天自动续上"。
//! 2. 匿名免费池**必须计入设备总闸**（否则一个脚本就能把我们所有免费节点打到封 IP）；
//!    但 UI 允许拆开显示「平台赠送 10 万」+「各节点独立水位」→ 所以 Provider 也是独立窗口。
//! 3. 金额型福利**绝不折算 token**（不搞假精确）；有没有余额只作为"能不能路由"的布尔信号，
//!    真正耗尽以上游 402 为准，由调用方熔断。
//! 4. **不允许任何绕过记账的通道**：`brain.rs` 直连免费池也必须先 `reserve`，
//!    拿不到预留就**不发请求**（把"撞 429/封 IP"前移到"根本不发"）。
//! 5. 启动 replay 必须快：目标 **< 50ms**，超过就记一条诊断；文件行数超上限时自动压实。
//!
//! ## 记账模型（两阶段）
//! - `reserve(scope, want)`：锁内同时校验设备父闸与 scope 子表，成功即预扣；
//! - `settle(res, actual)`：拿到真实用量就按真实值修正，没有就用预留值（标 `est`）；
//! - `release(res)`：请求失败/取消 → 归还预留，不记消耗。
//!
//! 落盘：`%APPDATA%/WebToExeLhm/quota/windows.jsonl`，append-only 事件流，
//! 与 `ledger/tasks.jsonl` 同族；单行损坏只丢一行，整表报废则备份后重建并上报。

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};

/// 设备层 scope id。
pub const DEVICE_SCOPE: &str = "device";
/// 设备额度的对外口径（UI/提示语统一用这句，禁止再叫"防滥用上限"）。
pub const DEVICE_GRANT_LABEL: &str = "平台每日赠送额度";
/// 设备每日赠送额度（Token）。可被 `WTE_QUOTA_TOKENS` 覆盖（沿用旧环境变量名）。
///
/// 2026-11-27 上调 100k→200k：三源子窗口合计 180k（OVH 40k + kilo 70k + pollinations 70k），
/// 父闸若仍卡 100k，会出现"子窗口还有水、父闸先灭"的错位——用户看到额度用完，其实 kilo 还能跑。
pub const DEFAULT_DEVICE_LIMIT: u64 = 200_000;
/// 单次请求最多预留多少 Token（防一次预留吃光整池；与 `MAX_TOKENS_GENERATION` 对齐）。
pub const MAX_RESERVE_PER_CALL: u64 = 16_384;
/// 账本行数上限：超过则启动时压实（重写成当前状态快照）。
const MAX_LINES: usize = 20_000;
/// replay 目标耗时（毫秒）：超过只记诊断，不阻塞启动。
pub const REPLAY_BUDGET_MS: u128 = 50;

/// 窗口类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowKind {
    /// 每日额度（UTC 跨天重置）
    Daily,
    /// 一次性额度（活动赠送，带 `resets_at`/到期时间，不重置）
    OneShot,
}

impl WindowKind {
    fn as_str(self) -> &'static str {
        match self {
            WindowKind::Daily => "daily",
            WindowKind::OneShot => "one_shot",
        }
    }
    fn parse(s: &str) -> Self {
        if s == "one_shot" {
            WindowKind::OneShot
        } else {
            WindowKind::Daily
        }
    }
}

/// 额度数字的来源：决定 UI 敢不敢写成"精确余额"。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowSource {
    /// 我们本地估的（必须标 `≈`）
    LocalEstimate,
    /// 供应商余额接口查到的
    RemoteProbe,
    /// 福利卡声明的（送多少、几号截止）
    DeclaredByCampaign,
}

impl WindowSource {
    fn as_str(self) -> &'static str {
        match self {
            WindowSource::LocalEstimate => "local_estimate",
            WindowSource::RemoteProbe => "remote_probe",
            WindowSource::DeclaredByCampaign => "declared_by_campaign",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "remote_probe" => WindowSource::RemoteProbe,
            "declared_by_campaign" => WindowSource::DeclaredByCampaign,
            _ => WindowSource::LocalEstimate,
        }
    }
}

/// 对外暴露的额度窗口（前端额度面板直接用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub scope: String,
    pub label: String,
    pub used: u64,
    pub limit: u64,
    pub resets_at: i64,
    pub kind: WindowKind,
    pub source: WindowSource,
    pub confidence: f32,
}

impl QuotaWindow {
    /// 剩余（limit=0 表示不限，返回 u64::MAX）。
    pub fn remaining(&self) -> u64 {
        if self.limit == 0 {
            return u64::MAX;
        }
        self.limit.saturating_sub(self.used)
    }
}

/// 预留句柄：`settle`/`release` 必须二选一，否则该次预留会留在账上（直到进程重启重放）。
#[derive(Debug, Clone)]
pub struct Reservation {
    scope: String,
    tokens: u64,
    /// 是否占用「平台每日赠送额度」父闸。自有 Key 渠道为 `false`（用户自己付费，不吃平台赠送）。
    counts_device: bool,
}

impl Reservation {
    pub fn scope(&self) -> &str {
        &self.scope
    }
    pub fn tokens(&self) -> u64 {
        self.tokens
    }
    pub fn counts_device(&self) -> bool {
        self.counts_device
    }
}

/// 额度不足。`resets_at` 给 UI 说"何时续上"。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuotaErr {
    Insufficient {
        scope: String,
        remaining: u64,
        resets_at: i64,
    },
    DeviceGiftExhausted {
        resets_at: i64,
    },
}

impl QuotaErr {
    pub fn message(&self) -> String {
        match self {
            QuotaErr::Insufficient {
                scope,
                remaining,
                resets_at,
            } => format!(
                "{scope} 今日额度只剩 {remaining} Token，不足本次请求（{} 自动续上）",
                fmt_reset(*resets_at)
            ),
            QuotaErr::DeviceGiftExhausted { resets_at } => format!(
                "{}今日已用完，{} 自动为您续上。绑定自己的 API Key 可立即继续使用。",
                DEVICE_GRANT_LABEL,
                fmt_reset(*resets_at)
            ),
        }
    }
}

/// 账本启动重放报告（供启动日志与 `kernel://error` 上报）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayReport {
    pub lines: usize,
    pub applied: usize,
    pub skipped_invalid: usize,
    pub compacted: bool,
    pub elapsed_ms: u128,
    pub slow: bool,
    pub corrupted: bool,
    pub path: String,
}

// ---------------------------------------------------------------------------
// 内部状态
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct WindowState {
    label: String,
    used: u64,
    limit: u64,
    resets_at: i64,
    kind: WindowKind,
    source: WindowSource,
    confidence: f32,
    /// 该 `used` 属于哪一天（UTC 日键）；Daily 窗口跨天自动归零。
    day: String,
}

impl WindowState {
    fn remaining_value(&self) -> u64 {
        if self.limit == 0 {
            return u64::MAX;
        }
        self.limit.saturating_sub(self.used)
    }
}

#[derive(Debug)]
struct Inner {
    windows: HashMap<String, WindowState>,
    day: String,
    /// 设备层今日请求次数（防脚本爆破，沿用旧 100 次/日口径）
    requests: u64,
    requests_day: String,
    /// 每个 scope 最近一次 grant 事件落在哪一天（UTC 日键）。
    /// 用途：`ensure_grant` 幂等——同一天重复启动不再追加 grant 行。
    grant_day: HashMap<String, String>,
}

impl Inner {
    fn new() -> Self {
        let day = today_key();
        Inner {
            windows: HashMap::new(),
            requests: 0,
            requests_day: day.clone(),
            day,
            grant_day: HashMap::new(),
        }
    }

    fn roll(&mut self) {
        let today = today_key();
        if self.requests_day != today {
            self.requests_day = today.clone();
            self.requests = 0;
        }
        if self.day == today {
            return;
        }
        self.day = today.clone();
        for st in self.windows.values_mut() {
            if st.kind == WindowKind::Daily {
                st.used = 0;
                st.day = today.clone();
                st.resets_at = next_reset_at();
            }
        }
    }

    fn ensure_window(&mut self, scope: &str, label: &str, limit: u64, kind: WindowKind, source: WindowSource) {
        let day = self.day.clone();
        self.windows.entry(scope.to_string()).or_insert_with(|| WindowState {
            label: label.to_string(),
            used: 0,
            limit,
            resets_at: if kind == WindowKind::Daily { next_reset_at() } else { 0 },
            kind,
            source,
            confidence: if source == WindowSource::RemoteProbe { 1.0 } else { 0.5 },
            day,
        });
    }

    fn remaining(&self, scope: &str) -> u64 {
        match self.windows.get(scope) {
            None => 0,
            Some(w) => w.remaining_value(),
        }
    }

    fn add(&mut self, scope: &str, delta: u64) {
        if let Some(w) = self.windows.get_mut(scope) {
            w.used = w.used.saturating_add(delta);
        }
    }

    fn sub(&mut self, scope: &str, delta: u64) {
        if let Some(w) = self.windows.get_mut(scope) {
            w.used = w.used.saturating_sub(delta);
        }
    }
}

// ---------------------------------------------------------------------------
// 事件（JSONL 一行一条）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Event {
    #[serde(default = "one")]
    v: u32,
    #[serde(default)]
    ts: i64,
    #[serde(rename = "ev", default)]
    ev: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    tokens: u64,
    #[serde(default)]
    limit: u64,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    label: String,
}

fn one() -> u32 {
    1
}

impl Event {
    /// 统一构造：`v`/`ts` 必须真填，否则重放时拿不到"事件发生的那天"，
    /// 跨天语义与 `resets_at` 都会算错（P0 真机自检踩到过）。
    fn new(ev: &str, scope: &str) -> Self {
        Event {
            v: 1,
            ts: unix_now(),
            ev: ev.to_string(),
            scope: scope.to_string(),
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------
// 内核
// ---------------------------------------------------------------------------

/// 额度账本。`file = None` 表示纯内存（单测/探针用）。
pub struct QuotaCore {
    inner: Mutex<Inner>,
    file: Option<PathBuf>,
}

impl QuotaCore {
    /// 打开账本：重放历史事件（目标 < 50ms），行数超限则压实。
    pub fn open(file: Option<PathBuf>) -> (Self, ReplayReport) {
        Self::open_impl(file, None)
    }

    /// 单测用：显式指定设备赠送额度（避免测试去改全局 env 造成并行串扰）。
    #[cfg(test)]
    pub fn open_with_device_limit(file: Option<PathBuf>, limit: u64) -> (Self, ReplayReport) {
        Self::open_impl(file, Some(limit))
    }

    fn open_impl(file: Option<PathBuf>, device_limit_override: Option<u64>) -> (Self, ReplayReport) {
        let dev_limit = device_limit_override.unwrap_or_else(device_limit);
        let started = Instant::now();
        let mut inner = Inner::new();
        let mut report = ReplayReport {
            lines: 0,
            applied: 0,
            skipped_invalid: 0,
            compacted: false,
            elapsed_ms: 0,
            slow: false,
            corrupted: false,
            path: String::new(),
        };
        let mut need_compact = false;

        if let Some(path) = &file {
            report.path = path.to_string_lossy().to_string();
            // 默认额度先立窗口（保证即使文件为空也有设备赠送额度）
            inner.ensure_window(
                DEVICE_SCOPE,
                DEVICE_GRANT_LABEL,
                dev_limit,
                WindowKind::Daily,
                WindowSource::LocalEstimate,
            );
            match std::fs::read_to_string(path) {
                Ok(text) => {
                    for line in text.lines() {
                        let line = line.trim();
                        if line.is_empty() {
                            continue;
                        }
                        report.lines += 1;
                        match serde_json::from_str::<Event>(line) {
                            Ok(ev) => {
                                apply_event(&mut inner, &ev);
                                report.applied += 1;
                            }
                            Err(_) => report.skipped_invalid += 1,
                        }
                    }
                    // 全部行都坏 → 判定整表报废
                    if report.lines > 0 && report.applied == 0 {
                        report.corrupted = true;
                        let backup = path.with_extension(format!(
                            "corrupt-{}",
                            unix_now()
                        ));
                        let _ = std::fs::rename(path, &backup);
                        inner = Inner::new();
                        inner.ensure_window(
                            DEVICE_SCOPE,
                            DEVICE_GRANT_LABEL,
                            dev_limit,
                            WindowKind::Daily,
                            WindowSource::LocalEstimate,
                        );
                    }
                    need_compact = report.lines > MAX_LINES;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    // 首次运行：建目录 + 空文件占位（与 ledger 同规矩）
                    ensure_parent(path);
                }
                Err(_) => {
                    report.corrupted = true;
                }
            }
        } else {
            inner.ensure_window(
                DEVICE_SCOPE,
                DEVICE_GRANT_LABEL,
                dev_limit,
                WindowKind::Daily,
                WindowSource::LocalEstimate,
            );
        }

        let core = QuotaCore {
            inner: Mutex::new(inner),
            file,
        };

        if need_compact {
            report.compacted = core.compact();
        }

        report.elapsed_ms = started.elapsed().as_millis();
        report.slow = report.elapsed_ms > REPLAY_BUDGET_MS;
        (core, report)
    }

    /// 立一条额度（已存在则只补大 `limit`，不动 `used`）。
    pub fn ensure_grant(
        &self,
        scope: &str,
        label: &str,
        limit: u64,
        kind: WindowKind,
        source: WindowSource,
    ) {
        let mut g = self.lock();
        g.roll();
        let today = g.day.clone();
        let existed = g.windows.contains_key(scope);
        let mut limit_raised = false;
        let mut label_changed = false;
        if existed {
            if let Some(w) = g.windows.get_mut(scope) {
                if limit > w.limit {
                    w.limit = limit;
                    limit_raised = true;
                }
                if w.label.is_empty() && w.label != label {
                    w.label = label.to_string();
                    label_changed = true;
                }
            }
        } else {
            g.ensure_window(scope, label, limit, kind, source);
        }
        // 幂等：今日已为同一 scope 落过 grant，且限额/文案没变 → 不重复写盘。
        let same_day_grant = g.grant_day.get(scope).map(|d| d == &today).unwrap_or(false);
        let need_emit = !existed || limit_raised || label_changed || !same_day_grant;
        if need_emit {
            g.grant_day.insert(scope.to_string(), today);
        }
        drop(g);
        if !need_emit {
            return;
        }
        let mut ev = Event::new("grant", scope);
        ev.limit = limit;
        ev.kind = kind.as_str().into();
        ev.source = source.as_str().into();
        ev.label = label.into();
        self.append(&ev);
    }

    /// 记一次请求进入（设备层次数，沿用 100 次/日口径）。
    pub fn note_request(&self) {
        let mut g = self.lock();
        g.roll();
        g.requests = g.requests.saturating_add(1);
        drop(g);
        self.append(&Event::new("request", DEVICE_SCOPE));
    }

    /// 今日设备请求次数。
    pub fn requests_today(&self) -> u64 {
        let mut g = self.lock();
        g.roll();
        g.requests
    }

    /// 原子「检查 + 记账」：同一把锁内判定请求上限并自增，返回是否放行。
    /// 消除 router 侧 `requests_today() >= limit` 与 `note_request()` 两次取锁之间的
    /// TOCTOU——否则 N 个并发请求同时读到「未超限」都放行，实际可越过 limit（Rust 网关 #7）。
    pub fn try_note_request(&self, limit: u64) -> bool {
        let mut g = self.lock();
        g.roll();
        if g.requests >= limit {
            return false;
        }
        g.requests = g.requests.saturating_add(1);
        drop(g);
        self.append(&Event::new("request", DEVICE_SCOPE));
        true
    }

    /// 请求前预留：设备父闸 + scope 子表，同一把锁内判定。
    pub fn reserve(&self, scope: &str, want: u64) -> Result<Reservation, QuotaErr> {
        self.reserve_scoped(scope, want, true)
    }

    /// 自有 Key 渠道的预留：只校验自己的子表，**不占**平台每日赠送额度。
    pub fn reserve_exempt(&self, scope: &str, want: u64) -> Result<Reservation, QuotaErr> {
        self.reserve_scoped(scope, want, false)
    }

    /// `counts_device=true` 时匿名免费池/网关请求都要过设备父闸（架构师裁决 2）。
    fn reserve_scoped(
        &self,
        scope: &str,
        want: u64,
        counts_device: bool,
    ) -> Result<Reservation, QuotaErr> {
        let mut g = self.lock();
        g.roll();
        let want = want.clamp(1, MAX_RESERVE_PER_CALL);

        // 子表（非设备层）先看自己的水位
        if scope != DEVICE_SCOPE {
            let rem = g.remaining(scope);
            let resets = g.windows.get(scope).map(|w| w.resets_at).unwrap_or(0);
            if rem < want {
                return Err(QuotaErr::Insufficient {
                    scope: scope.to_string(),
                    remaining: rem,
                    resets_at: resets,
                });
            }
        }
        // 父闸：设备赠送额度（匿名池也占用它）
        if counts_device {
            let dev_rem = g.remaining(DEVICE_SCOPE);
            if dev_rem < want {
                let resets = g.windows.get(DEVICE_SCOPE).map(|w| w.resets_at).unwrap_or(0);
                return Err(QuotaErr::DeviceGiftExhausted { resets_at: resets });
            }
            g.add(DEVICE_SCOPE, want);
        }
        if scope != DEVICE_SCOPE {
            g.add(scope, want);
        }
        Ok(Reservation {
            scope: scope.to_string(),
            tokens: want,
            counts_device,
        })
    }

    /// 结算：`actual=None` 表示拿不到真实用量，沿用预留值（记账标 `est`）。
    pub fn settle(&self, res: Reservation, actual: Option<u64>) {
        let actual = actual.unwrap_or(res.tokens);
        if actual != res.tokens {
            let mut g = self.lock();
            if actual > res.tokens {
                let extra = actual - res.tokens;
                if res.counts_device {
                    g.add(DEVICE_SCOPE, extra);
                }
                if res.scope != DEVICE_SCOPE {
                    g.add(&res.scope, extra);
                }
            } else {
                let back = res.tokens - actual;
                if res.counts_device {
                    g.sub(DEVICE_SCOPE, back);
                }
                if res.scope != DEVICE_SCOPE {
                    g.sub(&res.scope, back);
                }
            }
            drop(g);
        }
        if actual > 0 {
            let mut dev = Event::new("consume", DEVICE_SCOPE);
            dev.tokens = actual;
            if res.counts_device && res.scope == DEVICE_SCOPE {
                self.append(&dev);
            } else {
                if res.counts_device {
                    self.append(&dev);
                }
                dev.scope = res.scope.clone();
                self.append(&dev);
            }
        }
    }

    /// 归还预留（请求失败/取消）。不写事件。
    pub fn release(&self, res: Reservation) {
        let mut g = self.lock();
        if res.counts_device {
            g.sub(DEVICE_SCOPE, res.tokens);
        }
        if res.scope != DEVICE_SCOPE {
            g.sub(&res.scope, res.tokens);
        }
    }

    /// 某 scope 的（已用, 上限, resets_at）；未知 scope 返回 (0,0,0)。
    pub fn usage(&self, scope: &str) -> (u64, u64, i64) {
        let mut g = self.lock();
        g.roll();
        match g.windows.get(scope) {
            Some(w) => (w.used, w.limit, w.resets_at),
            None => (0, 0, 0),
        }
    }

    /// 为"没有水位"的自有渠道开一个不限子窗口（limit=0 = 不限），已存在则不动。
    pub fn open_unlimited_if_absent(&self, scope: &str, label: &str) {
        let mut g = self.lock();
        if g.windows.contains_key(scope) {
            return;
        }
        g.ensure_window(
            scope,
            label,
            0,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
    }

    /// 全量窗口（设备层排最前）——前端额度面板数据源。
    pub fn inventory(&self) -> Vec<QuotaWindow> {        let mut g = self.lock();
        g.roll();
        let mut out: Vec<QuotaWindow> = g
            .windows
            .iter()
            .map(|(k, w)| QuotaWindow {
                scope: k.clone(),
                label: w.label.clone(),
                used: w.used,
                limit: w.limit,
                resets_at: w.resets_at,
                kind: w.kind,
                source: w.source,
                confidence: w.confidence,
            })
            .collect();
        out.sort_by(|a, b| {
            let rank = |s: &str| if s == DEVICE_SCOPE { 0 } else { 1 };
            rank(&a.scope)
                .cmp(&rank(&b.scope))
                .then(a.scope.cmp(&b.scope))
        });
        out
    }

    /// 压实：把当前状态重写成「grant + consume」快照（原子替换）。
    fn compact(&self) -> bool {
        let Some(path) = &self.file else {
            return false;
        };
        let mut lines = String::new();
        {
            let g = self.lock();
            for (scope, w) in g.windows.iter() {
                let mut ev = Event::new("grant", scope);
                ev.limit = w.limit;
                ev.kind = w.kind.as_str().into();
                ev.source = w.source.as_str().into();
                ev.label = w.label.clone();
                if let Ok(s) = serde_json::to_string(&ev) {
                    lines.push_str(&s);
                    lines.push('\n');
                }
                if w.used > 0 {
                    let mut ev = Event::new("consume", scope);
                    ev.tokens = w.used;
                    if let Ok(s) = serde_json::to_string(&ev) {
                        lines.push_str(&s);
                        lines.push('\n');
                    }
                }
            }
        }
        let tmp = path.with_extension("tmp");
        if std::fs::write(&tmp, lines.as_bytes()).is_err() {
            return false;
        }
        std::fs::rename(&tmp, path).is_ok()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn append(&self, ev: &Event) {
        let Some(path) = &self.file else {
            return;
        };
        let line = match serde_json::to_string(ev) {
            Ok(s) => s,
            Err(_) => return,
        };
        ensure_parent(path);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = f.write_all(line.as_bytes());
            let _ = f.write_all(b"\n");
        }
    }
}

/// 重放一条事件。跨天语义按事件自身 `ts` 判定（保证隔天启动重放结果一致）。
fn apply_event(inner: &mut Inner, ev: &Event) {
    let day = utc_day_from_ts(ev.ts);
    if !day.is_empty() {
        if inner.requests_day != day {
            inner.requests_day = day.clone();
            inner.requests = 0;
        }
        if inner.day != day {
            inner.day = day.clone();
            for st in inner.windows.values_mut() {
                if st.kind == WindowKind::Daily {
                    st.used = 0;
                    st.day = day.clone();
                }
            }
        }
    }
    match ev.ev.as_str() {
        "grant" => {
            if ev.scope.is_empty() {
                return;
            }
            let kind = WindowKind::parse(&ev.kind);
            let source = WindowSource::parse(&ev.source);
            let label = if ev.label.is_empty() {
                ev.scope.clone()
            } else {
                ev.label.clone()
            };
            inner
                .windows
                .entry(ev.scope.clone())
                .and_modify(|w| {
                    if ev.limit > w.limit {
                        w.limit = ev.limit;
                    }
                    w.kind = kind;
                    w.source = source;
                    w.label = label.clone();
                })
                .or_insert_with(|| WindowState {
                    label,
                    used: 0,
                    limit: ev.limit,
                    resets_at: if kind == WindowKind::Daily {
                        next_reset_at_from_ts(ev.ts)
                    } else {
                        0
                    },
                    kind,
                    source,
                    confidence: if source == WindowSource::RemoteProbe { 1.0 } else { 0.5 },
                    day: inner.day.clone(),
                });
            if let Some(w) = inner.windows.get_mut(&ev.scope) {
                w.day = inner.day.clone();
            }
            // 记住该 scope 的 grant 落在哪一天，供 `ensure_grant` 幂等判定
            let gday = if day.is_empty() {
                utc_day_from_ts(ev.ts)
            } else {
                day.clone()
            };
            inner.grant_day.insert(ev.scope.clone(), gday);
        }
        "consume" => {
            if ev.scope.is_empty() || ev.tokens == 0 {
                return;
            }
            inner.add(&ev.scope, ev.tokens);
        }
        "request" => {
            inner.requests = inner.requests.saturating_add(1);
        }
        _ => {}
    }
}

// -------------------------------------------------------------------------------
// 全局注册（与 gateway::quota/budget 同模式）
// -------------------------------------------------------------------------------

static GLOBAL: OnceLock<Arc<QuotaCore>> = OnceLock::new();

/// v2 开关：**默认开启**，`WTE_QUOTA_V2=0/false` 可一键回退旧路径（灰度已转正）。
pub fn enabled() -> bool {
    std::env::var("WTE_QUOTA_V2")
        .map(|v| !(v.trim() == "0" || v.eq_ignore_ascii_case("false")))
        .unwrap_or(true)
}

/// 本机账本路径（`%APPDATA%/WebToExeLhm/quota/windows.jsonl`）。
pub fn default_path() -> Option<PathBuf> {
    let base = std::env::var("APPDATA").ok()?;
    Some(
        PathBuf::from(base)
            .join("WebToExeLhm")
            .join("quota")
            .join("windows.jsonl"),
    )
}

/// 启动账本（幂等）：返回重放报告；二次调用返回 `None`（已初始化）。
pub fn boot() -> Option<ReplayReport> {
    if GLOBAL.get().is_some() {
        return None;
    }
    let (core, report) = QuotaCore::open(default_path());
    // 设备层「平台每日赠送额度」也落一条 grant：重放时 resets_at 才有值（UI 能说清何时续上）
    core.ensure_grant(
        DEVICE_SCOPE,
        DEVICE_GRANT_LABEL,
        device_limit(),
        WindowKind::Daily,
        WindowSource::LocalEstimate,
    );
    // 匿名免费池三条节点水位（与 budget.rs 默认预算同源，保证两套口径不打架）
    for (id, label, limit) in [
        ("ovh", "OVH 免费节点", crate::gateway::budget::daily_budget("ovh")),
        ("kilo", "Kilo 免费节点", crate::gateway::budget::daily_budget("kilo")),
        (
            "pollinations",
            "Pollinations 免费节点",
            crate::gateway::budget::daily_budget("pollinations"),
        ),
    ] {
        core.ensure_grant(
            &provider_scope(id),
            label,
            limit,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
    }
    let _ = GLOBAL.set(Arc::new(core));
    Some(report)
}

/// 全局账本（未启动或未开启 v2 时可能为 None）。测试可直接 `boot_for_test`。
pub fn global() -> Option<&'static Arc<QuotaCore>> {
    GLOBAL.get()
}

/// 单测入口：装一个指定路径的内核并返回（不影响真实 APPDATA）。
#[cfg(test)]
pub fn boot_for_test(path: Option<PathBuf>) -> Arc<QuotaCore> {
    let (core, _report) = QuotaCore::open(path);
    Arc::new(core)
}

/// 推荐的预留量：按请求体字节粗估 prompt tokens（4 字节/token，与旧口径一致）。
pub fn estimate_prompt_tokens(body_bytes: usize) -> u64 {
    (body_bytes as u64 / 4).max(1)
}

/// 记账入口（调用方视角）：v2 未启用返回 `Ok(None)`（走旧路径）。
pub fn reserve_for(scope: &str, want: u64) -> Result<Option<Reservation>, QuotaErr> {
    if !enabled() {
        return Ok(None);
    }
    let Some(core) = global() else {
        return Ok(None);
    };
    core.reserve(scope, want).map(Some)
}

/// 渠道级预留（`gateway/upstream.rs` 用）：一次搞定"该渠道有没有水位 + 该不该占设备父闸"。
///
/// - 内置匿名免费节点（ovh/kilo/pollinations）：boot 已立水位，`counts_device=true`；
/// - 用户自有 Key 渠道：自动开一个「不限」子窗口（limit=0），`counts_device=false`
///   —— 不占平台每日赠送额度（架构师裁决 2/3：只对官方白嫖池计入）。
pub fn reserve_channel(
    scope: &str,
    label: &str,
    want: u64,
    counts_device: bool,
) -> Result<Option<Reservation>, QuotaErr> {
    if !enabled() {
        return Ok(None);
    }
    let Some(core) = global() else {
        return Ok(None);
    };
    core.open_unlimited_if_absent(scope, label);
    if counts_device {
        core.reserve(scope, want).map(Some)
    } else {
        core.reserve_exempt(scope, want).map(Some)
    }
}

/// 结算（`None` 时什么都不做）。
pub fn settle(res: Option<Reservation>, actual: Option<u64>) {
    if let (Some(core), Some(r)) = (global(), res) {
        core.settle(r, actual);
    }
}

/// 归还预留（`None` 时什么都不做）。
pub fn release(res: Option<Reservation>) {
    if let (Some(core), Some(r)) = (global(), res) {
        core.release(r);
    }
}

/// 流式响应的结算守卫：**流被客户端断开/进程提前退出也会结算**，
/// 避免"SSE 还没读完就断了 → 预扣永远挂着"这种漏账。
pub struct SettleGuard {
    core: Arc<QuotaCore>,
    res: Mutex<Option<Reservation>>,
    counted: std::sync::atomic::AtomicU64,
    /// 上游回的 usage.total_tokens（真值）。拿到就优先用——字节估算会把 SSE 包装、
    /// 思考链全文都算进去，实测一次「只回两个字」的请求能被估成 4.9k token（放大 60 倍），
    /// 这是「免费额度一天就没了」的真正原因。
    actual: std::sync::atomic::AtomicU64,
}

impl SettleGuard {
    /// 累加已流过的字节（按 4 字节/token 粗估）。
    pub fn add_bytes(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let est = estimate_prompt_tokens(bytes);
        self.counted
            .fetch_add(est, std::sync::atomic::Ordering::Relaxed);
    }
    /// 记录上游真值（`usage.total_tokens`）。结算时优先于字节估算。
    pub fn set_usage(&self, total: u64) {
        if total > 0 {
            self.actual
                .store(total, std::sync::atomic::Ordering::Relaxed);
        }
    }
    /// 当前估算用量（诊断用）。
    pub fn counted(&self) -> u64 {
        self.counted.load(std::sync::atomic::Ordering::Relaxed)
    }
}

impl Drop for SettleGuard {
    fn drop(&mut self) {
        let Some(res) = self
            .res
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        else {
            return;
        };
        let counted = self.counted.load(std::sync::atomic::Ordering::Relaxed);
        let actual = self.actual.load(std::sync::atomic::Ordering::Relaxed);
        if actual > 0 {
            // 上游给了真值就按真值记账（字节估算常放大数十倍）
            self.core.settle(res, Some(actual));
        } else if counted > 0 {
            self.core.settle(res, Some(counted));
        } else {
            self.core.release(res);
        }
    }
}

/// 把预留挂到一个结算守卫上（v2 未启用/未 boot 时返回 `None`）。
pub fn settle_guard(res: Reservation) -> Option<Arc<SettleGuard>> {
    let core = global()?.clone();
    Some(Arc::new(SettleGuard {
        core,
        res: Mutex::new(Some(res)),
        counted: std::sync::atomic::AtomicU64::new(0),
        actual: std::sync::atomic::AtomicU64::new(0),
    }))
}

/// 免费节点 / 账号 scope 名。
pub fn provider_scope(provider: &str) -> String {
    format!("provider:{provider}")
}

/// 账号 scope 名（key_id 用密钥指纹前 8 位，绝不落明文）。
pub fn account_scope(provider: &str, key_id: &str) -> String {
    format!("account:{provider}@{key_id}")
}

/// 福利卡 scope 名。
pub fn campaign_scope(id: &str) -> String {
    format!("campaign:{id}")
}

// -------------------------------------------------------------------------------
// 工具
// -------------------------------------------------------------------------------

fn device_limit() -> u64 {
    std::env::var("WTE_QUOTA_TOKENS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_DEVICE_LIMIT)
}

fn today_key() -> String {
    crate::gateway::quota::today_key()
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn utc_day_from_ts(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    // 直接复用 gateway::quota 的日键格式（UTC YYYY-MM-DD）
    crate::gateway::quota::day_key_from_secs(ts)
}

fn next_reset_at() -> i64 {
    next_reset_at_from_ts(unix_now())
}

fn next_reset_at_from_ts(ts: i64) -> i64 {
    if ts <= 0 {
        return 0;
    }
    (ts / 86_400 + 1) * 86_400
}

fn fmt_reset(at: i64) -> String {
    if at <= 0 {
        return "额度重置时间未知".to_string();
    }
    // 用本地时区近似展示：按 +08:00 换算（与软件整体口径一致）
    let secs = at + 8 * 3600;
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (h, m) = (rem / 3600, (rem % 3600) / 60);
    let (y, mo, d) = civil_from_days(days);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{m:02}")
}

/// days since 1970-01-01 → (Y, M, D)。Howard Hinnant 的 civil_from_days。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn ensure_parent(path: &Path) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
}

// -------------------------------------------------------------------------------
// 单测（P0 验收清单里可自动化的部分）
// -------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!(
            "wte_quota_v2_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    fn core_at(dir: &Path) -> (Arc<QuotaCore>, ReplayReport) {
        let path = dir.join("windows.jsonl");
        let (c, r) = QuotaCore::open(Some(path));
        let c = Arc::new(c);
        c.ensure_grant(
            &provider_scope("ovh"),
            "OVH 免费节点",
            40_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
        (c, r)
    }

    /// 原子「检查+记账」（Rust 网关 #7）：并发下不再靠 requests_today()+note_request() 两次
    /// 取锁（TOCTOU），单次调用内判定上限并自增，杜绝集体越限。
    #[test]
    fn test_try_note_request_atomic_limit() {
        let dir = tmpdir();
        let (c, _r) = core_at(&dir);
        // limit=2：前两次放行并记账，第三次拒绝且不超记。
        assert!(c.try_note_request(2), "第 1 次应放行");
        assert!(c.try_note_request(2), "第 2 次应放行");
        assert!(!c.try_note_request(2), "第 3 次应拒绝（已达上限）");
        assert_eq!(c.requests_today(), 2, "记账不得越过上限");
    }

    /// 重启不清零：这是"重启刷额度"漏洞的回归测试。
    #[test]
    fn usage_survives_restart() {
        let dir = tmpdir();
        let (c1, _) = core_at(&dir);
        let r = c1.reserve(&provider_scope("ovh"), 1_000).unwrap();
        c1.settle(r, Some(1_000));
        assert_eq!(c1.usage(DEVICE_SCOPE).0, 1_000);
        drop(c1);

        let (c2, report) = {
            let path = dir.join("windows.jsonl");
            let (c, r) = QuotaCore::open(Some(path));
            (Arc::new(c), r)
        };
        assert!(report.lines >= 2, "应重放到 consume 事件: {report:?}");
        assert_eq!(c2.usage(DEVICE_SCOPE).0, 1_000, "重启后设备已用必须保留");
        assert_eq!(c2.usage(&provider_scope("ovh")).0, 1_000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 渠道层预留不得重复扣设备父闸：router 已按整次请求计过设备额度。
    /// 旧实现两处都 `counts_device=true`，一次请求扣两遍，5 次就打穿 10 万/日。
    #[test]
    fn channel_reservation_does_not_double_charge_device() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        let (c, _) = QuotaCore::open(Some(path));
        c.ensure_grant(
            DEVICE_SCOPE,
            DEVICE_GRANT_LABEL,
            100_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
        c.ensure_grant(
            &provider_scope("kilo"),
            "Kilo 免费节点",
            50_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );

        // ① router：按 prompt 预留设备额度
        let dev = c.reserve(DEVICE_SCOPE, 1_000).unwrap();
        // ② 渠道层：只守 provider 子窗口，不得再扣设备
        let ch = c.reserve_exempt(&provider_scope("kilo"), 2_000).unwrap();
        assert_eq!(c.usage(DEVICE_SCOPE).0, 1_000, "渠道预留不得重复扣设备额度");
        assert_eq!(c.usage(&provider_scope("kilo")).0, 2_000);

        // ③ 结算：设备只按整次响应结算一次
        c.settle(dev, Some(1_500));
        c.settle(ch, Some(1_800));
        assert_eq!(c.usage(DEVICE_SCOPE).0, 1_500);
        assert_eq!(c.usage(&provider_scope("kilo")).0, 1_800);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 同一天反复启动不得重复刷 grant 行（真机 7 次启动写出 28 行的回归测试）。
    #[test]
    fn grant_is_idempotent_within_same_day() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        {
            let c = Arc::new(QuotaCore::open(Some(path.clone())).0);
            c.ensure_grant(
                &provider_scope("ovh"),
                "OVH 免费节点",
                40_000,
                WindowKind::Daily,
                WindowSource::LocalEstimate,
            );
            c.ensure_grant(
                &provider_scope("ovh"),
                "OVH 免费节点",
                40_000,
                WindowKind::Daily,
                WindowSource::LocalEstimate,
            );
        }
        {
            // 模拟第二次启动（同一天）
            let c = Arc::new(QuotaCore::open(Some(path.clone())).0);
            c.ensure_grant(
                &provider_scope("ovh"),
                "OVH 免费节点",
                40_000,
                WindowKind::Daily,
                WindowSource::LocalEstimate,
            );
        }
        let count = |p: &Path| {
            std::fs::read_to_string(p)
                .unwrap()
                .lines()
                .filter(|l| l.contains("\"ev\":\"grant\"") && l.contains("provider:ovh"))
                .count()
        };
        assert_eq!(count(&path), 1, "同一天同一 scope 只应有一条 grant");

        // 限额被调高 → 必须补一条，留下“额度变化”的审计痕迹
        let c = Arc::new(QuotaCore::open(Some(path.clone())).0);
        c.ensure_grant(
            &provider_scope("ovh"),
            "OVH 免费节点",
            60_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
        assert_eq!(count(&path), 2, "限额调高应补一条 grant");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 自有 Key 渠道不吃「平台每日赠送额度」（架构师裁决 2/3）：只记自己的子表。
    #[test]
    fn exempt_scope_does_not_touch_device_gift() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        c.open_unlimited_if_absent("provider:own-key", "自有 Key");
        let r = c.reserve_exempt("provider:own-key", 5_000).unwrap();
        assert!(!r.counts_device(), "自有 Key 必须不占父闸");
        c.settle(r, Some(5_000));
        assert_eq!(c.usage(DEVICE_SCOPE).0, 0, "自有 Key 不吃平台赠送额度");
        assert_eq!(c.usage("provider:own-key").0, 5_000, "自有子表要记消耗");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 流式结算守卫：流被中途丢弃也必须结算（断流漏账的回归测试）。
    #[test]
    fn settle_guard_settles_even_when_stream_aborted() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        let r = c.reserve(&provider_scope("ovh"), 5_000).unwrap();
        let guard = SettleGuard {
            core: c.clone(),
            res: Mutex::new(Some(r)),
            counted: std::sync::atomic::AtomicU64::new(0),
            actual: std::sync::atomic::AtomicU64::new(0),
        };
        guard.add_bytes(400); // 400 B ≈ 100 token
        assert_eq!(guard.counted(), 100);
        drop(guard); // 模拟断流：Drop 负责结算
        assert_eq!(c.usage(DEVICE_SCOPE).0, 100, "断流也必须结算实际用量");
        assert_eq!(c.usage(&provider_scope("ovh")).0, 100);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 上游回了 usage 真值 → 必须按真值结算，不能被字节估算（放大数十倍）带着走。
    #[test]
    fn settle_guard_prefers_upstream_usage_over_byte_estimate() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        let r = c.reserve(&provider_scope("ovh"), 5_000).unwrap();
        let guard = SettleGuard {
            core: c.clone(),
            res: Mutex::new(Some(r)),
            counted: std::sync::atomic::AtomicU64::new(0),
            actual: std::sync::atomic::AtomicU64::new(0),
        };
        guard.add_bytes(20_000); // 字节估算 ≈ 5000 token（含 SSE 包装与思考链）
        guard.set_usage(76); // 上游真值：prompt 23 + completion 53
        drop(guard);
        assert_eq!(c.usage(&provider_scope("ovh")).0, 76, "有真值必须按真值记账");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 预留不足 → 直接拒绝，调用方据此跳过渠道（不发上游请求）。
    #[test]
    fn reserve_fails_when_scope_exhausted() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        c.ensure_grant(
            &provider_scope("pollinations"),
            "Pollinations 免费节点",
            1_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
        assert!(c.reserve(&provider_scope("pollinations"), 900).is_ok());
        let err = c.reserve(&provider_scope("pollinations"), 900).unwrap_err();
        assert!(matches!(err, QuotaErr::Insufficient { .. }), "{err:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 设备父闸：子表还有水，但设备赠送额度已用完 → 必须被拦。
    #[test]
    fn device_gate_blocks_even_if_sub_has_room() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        let (c, _) = QuotaCore::open_with_device_limit(Some(path), 1_000);
        let c = Arc::new(c);
        c.ensure_grant(
            &provider_scope("kilo"),
            "Kilo 免费节点",
            50_000,
            WindowKind::Daily,
            WindowSource::LocalEstimate,
        );
        let r = c.reserve(&provider_scope("kilo"), 800).unwrap();
        c.settle(r, Some(800));
        let err = c
            .reserve(&provider_scope("kilo"), 400)
            .unwrap_err();
        assert!(matches!(err, QuotaErr::DeviceGiftExhausted { .. }), "{err:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真实用量优先：结算时按 actual 修正（多退少补）。
    #[test]
    fn settle_adjusts_to_actual_usage() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        let r = c.reserve(DEVICE_SCOPE, 2_000).unwrap();
        c.settle(r, Some(300));
        assert_eq!(c.usage(DEVICE_SCOPE).0, 300, "预留多了要退回来");
        let r = c.reserve(DEVICE_SCOPE, 100).unwrap();
        c.settle(r, Some(900));
        assert_eq!(c.usage(DEVICE_SCOPE).0, 1_200, "估算少了要补上");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 失败归还：release 之后水位恢复。
    #[test]
    fn release_returns_reservation() {
        let dir = tmpdir();
        let (c, _) = core_at(&dir);
        let before = c.usage(DEVICE_SCOPE).0;
        let r = c.reserve(&provider_scope("ovh"), 1_234).unwrap();
        c.release(r);
        assert_eq!(c.usage(DEVICE_SCOPE).0, before);
        assert_eq!(c.usage(&provider_scope("ovh")).0, before);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 跨天重置：昨天的消费不带到今天（用事件 ts 驱动重放，结果确定）。
    #[test]
    fn daily_window_resets_across_day_boundary() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        let yesterday_ts = unix_now() - 86_400;
        let mut lines = String::new();
        lines.push_str(&format!(
            "{{\"v\":1,\"ts\":{yesterday_ts},\"ev\":\"grant\",\"scope\":\"device\",\"limit\":{},\"kind\":\"daily\",\"source\":\"local_estimate\",\"label\":\"平台每日赠送额度\"}}\n",
            DEFAULT_DEVICE_LIMIT
        ));
        lines.push_str(&format!(
            "{{\"v\":1,\"ts\":{yesterday_ts},\"ev\":\"consume\",\"scope\":\"device\",\"tokens\":50000}}\n"
        ));
        std::fs::write(&path, lines).unwrap();
        let (c, _) = QuotaCore::open(Some(path));
        assert_eq!(c.usage(DEVICE_SCOPE).0, 0, "昨天的消耗不能算到今天");
        assert_eq!(c.usage(DEVICE_SCOPE).1, DEFAULT_DEVICE_LIMIT);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 损坏行跳过，不影响其余重放。
    #[test]
    fn corrupted_line_is_skipped() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        std::fs::write(
            &path,
            "{\"v\":1,\"ts\":0,\"ev\":\"grant\",\"scope\":\"provider:ovh\",\"limit\":40000,\"kind\":\"daily\"}\nNOT JSON\n{\"v\":1,\"ts\":0,\"ev\":\"consume\",\"scope\":\"provider:ovh\",\"tokens\":7}\n",
        )
        .unwrap();
        let (c, report) = QuotaCore::open(Some(path));
        assert_eq!(report.skipped_invalid, 1);
        assert!(report.applied >= 2);
        assert_eq!(c.usage(&provider_scope("ovh")).0, 7);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// replay 性能：2000 行账本必须在 50ms 预算内读完（启动不能变慢）。
    #[test]
    fn replay_is_fast_enough() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        let mut text = String::with_capacity(200_000);
        text.push_str("{\"v\":1,\"ts\":0,\"ev\":\"grant\",\"scope\":\"device\",\"limit\":100000,\"kind\":\"daily\"}\n");
        for _ in 0..2_000 {
            text.push_str("{\"v\":1,\"ts\":0,\"ev\":\"consume\",\"scope\":\"device\",\"tokens\":3}\n");
        }
        std::fs::write(&path, text).unwrap();
        let (c, report) = QuotaCore::open(Some(path));
        assert!(report.elapsed_ms < REPLAY_BUDGET_MS, "重放超预算: {report:?}");
        assert_eq!(c.usage(DEVICE_SCOPE).0, 6_000);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 行数超上限 → 自动压实，且压实后账本语义不变。
    #[test]
    fn oversized_ledger_is_compacted() {
        let dir = tmpdir();
        let path = dir.join("windows.jsonl");
        let mut text = String::new();
        text.push_str("{\"v\":1,\"ts\":0,\"ev\":\"grant\",\"scope\":\"device\",\"limit\":100000,\"kind\":\"daily\"}\n");
        for _ in 0..(MAX_LINES + 50) {
            text.push_str("{\"v\":1,\"ts\":0,\"ev\":\"consume\",\"scope\":\"device\",\"tokens\":0}\n");
        }
        std::fs::write(&path, text).unwrap();
        let (c, report) = QuotaCore::open(Some(path.clone()));
        assert!(report.compacted, "{report:?}");
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(
            after.lines().count() < 20,
            "压实后应只剩窗口快照，实际 {} 行",
            after.lines().count()
        );
        assert_eq!(c.usage(DEVICE_SCOPE).0, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
