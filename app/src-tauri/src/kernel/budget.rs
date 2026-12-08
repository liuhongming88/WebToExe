//! 任务级预算（L6 P0 · kernel/budget）
//!
//! 把「轮次上限 / 时间上限 / Token 上限 / 金额上限」统一成一个可记账对象。
//! 语义约定：
//!   - 预算是消耗型的，只增不减；
//!   - `Warning` 只提示不打断（≥70%），`Exhausted` 才允许停循环；
//!   - 任一维度触顶都独立生效，停的时候带回 `ExhaustedDim`，前端能说清钱花在哪一维。
//!
//! 本模块不依赖 Tauri / 网络 / 文件系统，纯逻辑，可直接单测。
use serde::{Deserialize, Serialize};
use std::time::Instant;

/// 默认单任务 Token 上限：30 万（约等于免费池 40 轮的中等对话量）
pub const DEFAULT_MAX_TOKENS: u64 = 300_000;
/// 默认单任务墙钟上限：15 分钟
pub const DEFAULT_MAX_WALL_MS: u64 = 900_000;
/// 默认单任务轮次上限：40（替代原 max_turns=8 / maxTurns=6）
pub const DEFAULT_MAX_ROUNDS: u32 = 40;
/// 告警线：用量达到 70% 时给 UI 提示，不打断
pub const DEFAULT_WARN_RATIO: f32 = 0.7;

/// 预算上限。任一字段为 0 表示该维度**不限额**。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BudgetLimits {
    pub max_tokens: u64,
    pub max_wall_ms: u64,
    pub max_rounds: u32,
    pub max_cost_cents: u64,
}

impl Default for BudgetLimits {
    fn default() -> Self {
        Self {
            max_tokens: DEFAULT_MAX_TOKENS,
            max_wall_ms: DEFAULT_MAX_WALL_MS,
            max_rounds: DEFAULT_MAX_ROUNDS,
            max_cost_cents: 0,
        }
    }
}

impl BudgetLimits {
    /// 兜底校验：全 0 视为「完全不限」，但轮次与墙钟给一个硬底，避免真正无界。
    pub fn normalized(self) -> Self {
        Self {
            max_tokens: self.max_tokens,
            max_wall_ms: if self.max_wall_ms == 0 {
                DEFAULT_MAX_WALL_MS
            } else {
                self.max_wall_ms
            },
            max_rounds: if self.max_rounds == 0 {
                DEFAULT_MAX_ROUNDS
            } else {
                self.max_rounds
            },
            max_cost_cents: self.max_cost_cents,
        }
    }
}

/// 上游返回的用量（OpenAI 兼容 usage 字段）
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

impl Usage {
    pub fn total(&self) -> u64 {
        self.prompt_tokens + self.completion_tokens
    }
}

/// 已消耗
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSpent {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub rounds: u32,
    pub wall_ms: u64,
    pub cost_cents: u64,
}

impl BudgetSpent {
    pub fn total_tokens(&self) -> u64 {
        self.tokens_in + self.tokens_out
    }
}

/// 触顶维度
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExhaustedDim {
    Tokens,
    WallClock,
    Rounds,
    Cost,
}

impl ExhaustedDim {
    /// 友好中文标签（用于判停消息/任务状态展示，区分「额度」与「预算」口径）。
    /// 平台任务预算维度：Token 预算 / 墙钟 / 轮次 / 金额。上游「免费额度用尽」
    /// 是另一概念（gateway usage），由前端 usage.exhausted 独立展示。
    pub fn label_cn(self) -> &'static str {
        match self {
            ExhaustedDim::Tokens => "Token 预算",
            ExhaustedDim::WallClock => "墙钟时间",
            ExhaustedDim::Rounds => "轮次",
            ExhaustedDim::Cost => "金额",
        }
    }
}

/// 预算判定结果
#[derive(Debug, Clone, PartialEq)]
pub enum BudgetVerdict {
    /// 正常
    Ok,
    /// 已达告警线（携带最大占用比），不打断
    Warning(f32),
    /// 任一维度触顶，循环必须停
    Exhausted(ExhaustedDim),
}

/// 快照：给前端 HUD 与任务账本使用
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSnapshot {
    pub limits: BudgetLimits,
    pub spent: BudgetSpent,
    /// 最大维度占用比（0.0 ~ N）
    pub ratio: f32,
    /// 触顶维度（未触顶为 None）
    pub exhausted: Option<ExhaustedDim>,
}

/// 任务级预算
#[derive(Debug, Clone)]
pub struct TaskBudget {
    limits: BudgetLimits,
    spent: BudgetSpent,
    warn_ratio: f32,
    started: Instant,
}

impl TaskBudget {
    pub fn new(limits: BudgetLimits) -> Self {
        Self {
            limits: limits.normalized(),
            spent: BudgetSpent::default(),
            warn_ratio: DEFAULT_WARN_RATIO,
            started: Instant::now(),
        }
    }

    pub fn limits(&self) -> &BudgetLimits {
        &self.limits
    }

    /// 每轮开始调用：先判「是否已用满允许轮数」，未满则轮次 +1 并判定其余维度。
    ///
    /// 语义：`max_rounds = N` 表示**最多进入 N 轮**；第 N+1 次进入时直接判耗尽，
    /// 已进入的轮次一律正常执行（不会出现「第 3 轮进去一半被砍」）。
    pub fn tick_round(&mut self) -> BudgetVerdict {
        if self.limits.max_rounds != 0 && self.spent.rounds >= self.limits.max_rounds {
            self.spent.wall_ms = self.started.elapsed().as_millis() as u64;
            return BudgetVerdict::Exhausted(ExhaustedDim::Rounds);
        }
        self.spent.rounds = self.spent.rounds.saturating_add(1);
        self.evaluate()
    }

    /// 拿到上游 usage 后记账
    pub fn charge(&mut self, usage: Usage) -> BudgetVerdict {
        self.spent.tokens_in = self.spent.tokens_in.saturating_add(usage.prompt_tokens);
        self.spent.tokens_out = self.spent.tokens_out.saturating_add(usage.completion_tokens);
        self.evaluate()
    }

    /// 金额记账（分）；当前仅单测覆盖，生产金额由账本计量器记录。
    #[cfg(test)]
    pub fn charge_cost_cents(&mut self, cents: u64) -> BudgetVerdict {
        self.spent.cost_cents = self.spent.cost_cents.saturating_add(cents);
        self.evaluate()
    }

    /// 防线二 · 人类拍板「继续」后上调 Token 上限（不重置已用，避免重复刷账）。
    /// 语义：每次拍板在既有上限上再叠一个 `extra` 的预算窗口，任务继续跑；
    /// 若再次达上限，会再次挂起等拍板（循环可控，不会无限自动烧钱）。
    pub fn add_token_budget(&mut self, extra: u64) {
        self.limits.max_tokens = self.limits.max_tokens.saturating_add(extra);
    }

    pub fn snapshot(&self) -> BudgetSnapshot {
        let wall_ms = self.started.elapsed().as_millis() as u64;
        let (ratio, dim) = self.ratios_with_wall(wall_ms);
        BudgetSnapshot {
            limits: self.limits,
            spent: BudgetSpent {
                wall_ms,
                ..self.spent
            },
            ratio,
            exhausted: if ratio >= 1.0 { Some(dim) } else { None },
        }
    }

    fn ratios_with_wall(&self, wall_ms: u64) -> (f32, ExhaustedDim) {
        let items = [
            (
                ratio_of(self.spent.total_tokens(), self.limits.max_tokens),
                ExhaustedDim::Tokens,
            ),
            (
                ratio_of(self.spent.rounds as u64, self.limits.max_rounds as u64),
                ExhaustedDim::Rounds,
            ),
            (
                ratio_of(wall_ms, self.limits.max_wall_ms),
                ExhaustedDim::WallClock,
            ),
            (
                ratio_of(self.spent.cost_cents, self.limits.max_cost_cents),
                ExhaustedDim::Cost,
            ),
        ];
        let mut max = 0.0f32;
        let mut dim = ExhaustedDim::Tokens;
        for (r, d) in items {
            if r > max {
                max = r;
                dim = d;
            }
        }
        (max, dim)
    }

    fn evaluate(&mut self) -> BudgetVerdict {
        self.spent.wall_ms = self.started.elapsed().as_millis() as u64;
        // 轮次由 tick_round 前置判定，这里只算其余三个「消耗型」维度
        let items = [
            (
                ratio_of(self.spent.total_tokens(), self.limits.max_tokens),
                ExhaustedDim::Tokens,
            ),
            (
                ratio_of(self.spent.wall_ms, self.limits.max_wall_ms),
                ExhaustedDim::WallClock,
            ),
            (
                ratio_of(self.spent.cost_cents, self.limits.max_cost_cents),
                ExhaustedDim::Cost,
            ),
        ];
        let mut ratio = 0.0f32;
        let mut dim = ExhaustedDim::Tokens;
        for (r, d) in items {
            if r > ratio {
                ratio = r;
                dim = d;
            }
        }
        if ratio >= 1.0 {
            BudgetVerdict::Exhausted(dim)
        } else if ratio >= self.warn_ratio {
            BudgetVerdict::Warning(ratio)
        } else {
            BudgetVerdict::Ok
        }
    }
}

/// 占用比：限额为 0 视为不限，返回 0
fn ratio_of(used: u64, limit: u64) -> f32 {
    if limit == 0 {
        0.0
    } else {
        used as f32 / limit as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exhausted_dim_label_is_friendly_chinese() {
        assert_eq!(ExhaustedDim::Tokens.label_cn(), "Token 预算");
        assert_eq!(ExhaustedDim::WallClock.label_cn(), "墙钟时间");
        assert_eq!(ExhaustedDim::Rounds.label_cn(), "轮次");
        assert_eq!(ExhaustedDim::Cost.label_cn(), "金额");
    }

    fn limits(rounds: u32, tokens: u64) -> BudgetLimits {
        BudgetLimits {
            max_tokens: tokens,
            max_wall_ms: DEFAULT_MAX_WALL_MS,
            max_rounds: rounds,
            max_cost_cents: 0,
        }
    }

    #[test]
    fn rounds_exhaust_independently() {
        let mut b = TaskBudget::new(limits(3, 0));
        assert_eq!(b.tick_round(), BudgetVerdict::Ok);
        assert_eq!(b.tick_round(), BudgetVerdict::Ok);
        assert_eq!(b.tick_round(), BudgetVerdict::Ok);
        // 第 4 轮越界
        assert_eq!(
            b.tick_round(),
            BudgetVerdict::Exhausted(ExhaustedDim::Rounds)
        );
    }

    #[test]
    fn tokens_exhaust_and_warning() {
        let mut b = TaskBudget::new(limits(40, 300_000));
        // 21 万 / 30 万 = 70% → 告警不打断
        assert!(matches!(
            b.charge(Usage {
                prompt_tokens: 150_000,
                completion_tokens: 60_000
            }),
            BudgetVerdict::Warning(_)
        ));
        // 再 +15 万 = 36 万 → 触顶
        assert_eq!(
            b.charge(Usage {
                prompt_tokens: 100_000,
                completion_tokens: 50_000
            }),
            BudgetVerdict::Exhausted(ExhaustedDim::Tokens)
        );
    }

    #[test]
    fn cost_exhaust_independently() {
        let mut lim = limits(40, 0);
        lim.max_cost_cents = 100;
        let mut b = TaskBudget::new(lim);
        assert!(matches!(
            b.charge_cost_cents(70),
            BudgetVerdict::Warning(_)
        ));
        assert_eq!(
            b.charge_cost_cents(40),
            BudgetVerdict::Exhausted(ExhaustedDim::Cost)
        );
    }

    #[test]
    fn snapshot_reports_ratio_and_dim() {
        let mut b = TaskBudget::new(limits(2, 0));
        b.tick_round();
        b.tick_round();
        let s = b.snapshot();
        assert_eq!(s.exhausted, Some(ExhaustedDim::Rounds));
        assert!((s.ratio - 1.0).abs() < 1e-4);
        assert_eq!(s.spent.rounds, 2);
    }

    #[test]
    fn zero_limit_means_unlimited_for_that_dim() {
        let mut lim = limits(40, 0);
        lim.max_wall_ms = 1; // 1ms，必然触顶
        lim.max_rounds = 0; // 归一化后回到默认 40
        let mut b = TaskBudget::new(lim);
        assert_eq!(b.limits().max_rounds, DEFAULT_MAX_ROUNDS);
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert_eq!(
            b.tick_round(),
            BudgetVerdict::Exhausted(ExhaustedDim::WallClock)
        );
    }

    /// 防线二：人类拍板「继续」→ 上限上调，任务可继续（已用不重置）。
    #[test]
    fn add_token_budget_raises_cap_without_resetting_usage() {
        let mut b = TaskBudget::new(limits(40, 100_000));
        // 用满 10 万 → 触顶
        assert_eq!(
            b.charge(Usage {
                prompt_tokens: 80_000,
                completion_tokens: 20_000
            }),
            BudgetVerdict::Exhausted(ExhaustedDim::Tokens)
        );
        // 拍板「继续」：上限 +10 万，已用保持不变
        b.add_token_budget(100_000);
        assert_eq!(b.limits().max_tokens, 200_000);
        assert_eq!(b.snapshot().spent.total_tokens(), 100_000, "已用不得被重置");
        // 还能再跑一段，再次触顶时再次挂起
        assert_eq!(
            b.charge(Usage {
                prompt_tokens: 60_000,
                completion_tokens: 60_000
            }),
            BudgetVerdict::Exhausted(ExhaustedDim::Tokens)
        );
    }
}
