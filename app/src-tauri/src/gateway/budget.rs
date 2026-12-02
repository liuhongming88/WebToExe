//! 厂商级每日 Token 预算。
//!
//! 与 `quota.rs` / `ratelimit.rs` 的分工：
//! - `quota`：**设备级**每日总额（防脚本白嫖）；
//! - `ratelimit`：**渠道级**单位时间请求频次（防 IP 被封）；
//! - `budget`（本模块）：**渠道级**每日 Token 总额（防单一免费渠道被吃干、逼近上游免费额度）。
//!
//! 在多家免费厂商之间自动故障转移，靠的就是给每个厂商单独记 token 预算：
//! 某家额度用尽即跳过，自动落到下一家。本模块把这套能力内嵌进本地网关——
//! - 渠道键：内置节点按 `source` 聚合（`openrouter` 与 `kilo` 共用同一上游额度），
//!   私有节点按 `channel_id` 独立记账；
//! - 超预算：`auto/fast` 直接跳过该渠道，落到其余免费池；指名模型则快速失败并提示改用 auto；
//! - 跨天（UTC 日期变化）自动清零；
//! - 限额默认按内置免费池分配（合计 ≈ 设备日配额，保证「集中打一家时仍有其它家可用」），
//!   可用环境变量 `WTE_BUDGET_<渠道键>` 覆盖（设为 `0` 表示不限，私有渠道默认不限）。
//!
//! 存储：内存态（与网关同生共死，重启清零）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// 内置来源默认每日 Token 预算（合计 190k，与设备日配额 200k 留 10k 余量）。
///
/// 2026-11-27 上调：OVH 在本机 IP 全模型 429、实际一天用不上 1k，把它的额度让给
/// 真能跑的 kilo / pollinations（pollinations 此前本机连不上一直是 0 消耗，现已恢复）。
/// 2026-12-02 实测 OVH 仍然全模型 429，40k 预算整天用不出去；再压到 20k，
/// 把额度让给当天真能出结果的 kilo / pollinations，免费池才不至于下午就「没额度」。
const DEFAULT_BUDGET_OVH: u64 = 20_000;
const DEFAULT_BUDGET_KILO: u64 = 85_000;
const DEFAULT_BUDGET_POLLINATIONS: u64 = 85_000;
/// 需用户自有 Key 的渠道，默认不设限（花的是用户自己的额度）。
const DEFAULT_BUDGET_KEYED: u64 = 0;

/// 单渠道预算状态（跨天则清零重计）。
#[derive(Debug, Clone)]
struct BudgetState {
    date: String,
    used: u64,
}

/// 渠道级每日 Token 预算账本。
#[derive(Debug, Default)]
pub struct BudgetLedger {
    states: Mutex<HashMap<String, BudgetState>>,
}

impl BudgetLedger {
    /// 新建空账本。
    pub fn new() -> Self {
        BudgetLedger {
            states: Mutex::new(HashMap::new()),
        }
    }

    /// 该渠道当前是否还有预算（限额 0 = 不限，恒放行）。
    pub fn allow(&self, key: &str) -> bool {
        let limit = daily_budget(key);
        limit == 0 || self.used(key) < limit
    }

    /// 记录本次响应消耗的 Token 估算（按上游字节 /4 粗估，与 `quota` 同口径）。
    pub fn add_tokens(&self, key: &str, tokens: u64) {
        if tokens == 0 {
            return;
        }
        let today = crate::gateway::quota::today_key();
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        let st = states.entry(key.to_string()).or_insert_with(|| BudgetState {
            date: today.clone(),
            used: 0,
        });
        if st.date != today {
            st.date = today;
            st.used = 0;
        }
        st.used = st.used.saturating_add(tokens);
    }

    /// 该渠道今日已用 Token（跨天自动归零）。
    pub fn used(&self, key: &str) -> u64 {
        let today = crate::gateway::quota::today_key();
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        match states.get_mut(key) {
            Some(st) => {
                if st.date != today {
                    st.date = today;
                    st.used = 0;
                }
                st.used
            }
            None => 0,
        }
    }

    /// 该渠道今日（已用, 限额）；限额 0 = 不限。
    pub fn usage(&self, key: &str) -> (u64, u64) {
        (self.used(key), daily_budget(key))
    }

    /// 清空某渠道计数（测试/调试用）。
    pub fn reset(&self, key: &str) {
        self.states.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
    }
}

/// 渠道预算键：私有节点按 `channel_id` 独立记账；内置节点按 `source` 聚合。
/// `openrouter` 条目实际经 kilo 网关透传，必须与 kilo 共用同一份额度。
pub fn budget_key(source: &str, channel_id: Option<&str>) -> String {
    if let Some(cid) = channel_id.map(str::trim).filter(|s| !s.is_empty()) {
        return cid.to_string();
    }
    match source {
        "openrouter" => "kilo".to_string(),
        s => s.to_string(),
    }
}

/// 渠道每日 Token 限额（0 = 不限）。
/// 优先级：`WTE_BUDGET_<渠道键>` 环境变量 > 内置默认。
pub fn daily_budget(key: &str) -> u64 {
    if let Ok(v) = std::env::var(budget_env_name(key)) {
        if let Ok(n) = v.trim().parse::<u64>() {
            return n;
        }
    }
    default_budget(key)
}

/// 环境变量名：`WTE_BUDGET_<KEY>`（非字母数字转下划线并大写，如 `my-ovh` → `WTE_BUDGET_MY_OVH`）。
fn budget_env_name(key: &str) -> String {
    let mut out = String::from("WTE_BUDGET_");
    for c in key.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_uppercase());
        } else {
            out.push('_');
        }
    }
    out
}

/// 内置默认预算分配。
fn default_budget(key: &str) -> u64 {
    match key {
        "ovh" => DEFAULT_BUDGET_OVH,
        "kilo" => DEFAULT_BUDGET_KILO,
        "pollinations" => DEFAULT_BUDGET_POLLINATIONS,
        // 用户私有渠道 / 需自有 Key 的渠道：花用户自己的额度，默认不设限
        _ => DEFAULT_BUDGET_KEYED,
    }
}

// ---------------------------------------------------------------------------
// 全局注册（供 Tauri IPC 展示预算；与 health::register_global 同模式）。
// ---------------------------------------------------------------------------
static GLOBAL: OnceLock<Arc<BudgetLedger>> = OnceLock::new();

/// 网关启动时注册全局句柄（多次调用幂等，仅首次生效）。
pub fn register_global(ledger: Arc<BudgetLedger>) {
    let _ = GLOBAL.set(ledger);
}

/// 读取全局预算账本（未注册返回 None）。
pub fn global() -> Option<&'static Arc<BudgetLedger>> {
    GLOBAL.get()
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn builtin_sources_have_expected_defaults() {
        // env 覆盖测试会改 WTE_BUDGET_OVH，读默认值必须与它串行
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(daily_budget("ovh"), DEFAULT_BUDGET_OVH);
        assert_eq!(daily_budget("kilo"), DEFAULT_BUDGET_KILO);
        assert_eq!(daily_budget("pollinations"), DEFAULT_BUDGET_POLLINATIONS);
        // 私有 / 需 Key 渠道默认不限
        assert_eq!(daily_budget("my-ovh"), 0);
    }

    #[test]
    fn openrouter_shares_kilo_budget_key() {
        assert_eq!(budget_key("openrouter", None), "kilo");
        assert_eq!(budget_key("ovh", None), "ovh");
        // 私有渠道按 channel_id 独立记账，与 source 无关
        assert_eq!(budget_key("ovh", Some("my-ovh")), "my-ovh");
        // 空 id 回落到 source
        assert_eq!(budget_key("kilo", Some("  ")), "kilo");
    }

    #[test]
    fn blocks_after_budget_exhausted() {
        // 用 pollinations（env 覆盖测试只动 ovh），避免并行测试串扰
        let l = BudgetLedger::new();
        assert!(l.allow("pollinations"));
        l.add_tokens("pollinations", DEFAULT_BUDGET_POLLINATIONS - 1);
        assert!(l.allow("pollinations"), "未到上限应继续放行");
        l.add_tokens("pollinations", 1);
        assert!(!l.allow("pollinations"), "达到上限后应跳过该渠道");
        assert_eq!(l.used("pollinations"), DEFAULT_BUDGET_POLLINATIONS);
        assert_eq!(
            l.usage("pollinations"),
            (DEFAULT_BUDGET_POLLINATIONS, DEFAULT_BUDGET_POLLINATIONS)
        );
    }

    #[test]
    fn private_channel_is_unlimited_by_default() {
        let l = BudgetLedger::new();
        l.add_tokens("my-private", u64::MAX / 2);
        assert!(l.allow("my-private"), "私有渠道默认不限额度");
        assert_eq!(l.usage("my-private").1, 0);
    }

    #[test]
    fn per_channel_independent() {
        let l = BudgetLedger::new();
        l.add_tokens("pollinations", DEFAULT_BUDGET_POLLINATIONS);
        assert!(!l.allow("pollinations"));
        assert!(l.allow("kilo"), "其它渠道不受影响");
        assert_eq!(l.used("kilo"), 0);
    }

    #[test]
    fn env_override_changes_limit() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("WTE_BUDGET_OVH", "10");
        assert_eq!(daily_budget("ovh"), 10);
        let l = BudgetLedger::new();
        l.add_tokens("ovh", 10);
        assert!(!l.allow("ovh"));
        // 0 表示不限
        std::env::set_var("WTE_BUDGET_OVH", "0");
        assert!(l.allow("ovh"));
        std::env::remove_var("WTE_BUDGET_OVH");
    }

    #[test]
    fn env_name_is_normalized() {
        assert_eq!(budget_env_name("ovh"), "WTE_BUDGET_OVH");
        assert_eq!(budget_env_name("my-ovh"), "WTE_BUDGET_MY_OVH");
        assert_eq!(budget_env_name("a.b:c"), "WTE_BUDGET_A_B_C");
    }

    #[test]
    fn stale_date_resets_usage() {
        let l = BudgetLedger::new();
        // 手工塞一条「昨天」的计数，读取时应清零
        l.states.lock().unwrap_or_else(|e| e.into_inner()).insert(
            "pollinations".into(),
            BudgetState {
                date: "1970-01-01".into(),
                used: 999_999,
            },
        );
        assert_eq!(l.used("pollinations"), 0, "跨天应自动清零");
        assert!(l.allow("pollinations"));
    }
}
