//! Driver：生产主循环唯一权威内核（L6 P0）。
//!
//! `brain.rs` 的异步主循环通过 Driver 统一完成：
//!   1. 记账（`TaskBudget`）；
//!   2. 判停（预算耗尽 / 取消）；
//!   3. 给升级指令（`Reflector` 的阶梯）。
//!
//! 内核不解析动作、不编译、不调模型——这些仍由 host 负责。
//! 不再保留仅供测试的同步第二套循环。

pub mod budget;
pub mod config;
/// 领域适配层（L7）：代码 / 网文 / 视频脚本 / 文档的验收口径与置信上限
pub mod domain;
pub mod ledger;
pub mod reflect;
/// 长任务全状态快照 / 断点续跑 / 目标变更溯源（L7 P3）
pub mod run_state;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use budget::{BudgetLimits, BudgetSnapshot, BudgetVerdict, ExhaustedDim, TaskBudget, Usage};
use reflect::{ErrorClass, Escalation, ReflectThresholds, Reflection, Reflector};

/// 循环停止原因；正常完成与 host 错误由 brain 主循环直接收敛，不经过 Driver。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    /// 预算耗尽
    BudgetExhausted,
    /// 阶梯走到头，上报用户
    GiveUp,
    /// 用户取消
    Canceled,
}

impl StopReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            StopReason::BudgetExhausted => "budgetExhausted",
            StopReason::GiveUp => "giveUp",
            StopReason::Canceled => "canceled",
        }
    }
}

/// 内核给出的判停信号（落成错误码 / 事件 / 账本是 host 的事）
#[derive(Debug, Clone)]
pub struct StopSignal {
    pub reason: StopReason,
    pub message: String,
    pub exhausted: Option<ExhaustedDim>,
}

fn exhausted_signal(dim: ExhaustedDim, snap: &BudgetSnapshot) -> StopSignal {
    StopSignal {
        reason: StopReason::BudgetExhausted,
        message: format!(
            "任务预算耗尽（{}）：已用 {} 轮 / {} 秒，最高维度占用 {:.0}%。已停止，\
             调大 %APPDATA%/WebToExeLhm/budget.json 的 limits 后可重试。",
            dim.label_cn(),
            snap.spent.rounds,
            snap.spent.wall_ms / 1000,
            snap.ratio * 100.0
        ),
        exhausted: Some(dim),
    }
}

/// 生产循环驱动器：把「记账 / 判停 / 升级阶梯」暴露成
/// `轮前 → 轮后 → 有进展 / 失败` 四个钩子。
///
/// `brain.rs` 的主循环是 async，且「执行一步」被拆成多个分支
/// （写文件 / 编译 / 感知动作 / 移交插件…），所以生产端只保留这一份驱动器，
/// 不再维护同步参考循环，避免两套轮次与失败处理继续漂移。
pub struct Driver {
    budget: TaskBudget,
    reflector: Reflector,
    cancel: Option<Arc<AtomicBool>>,
}

impl Driver {
    pub fn new(
        limits: BudgetLimits,
        thresholds: ReflectThresholds,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Self {
        Self {
            budget: TaskBudget::new(limits),
            reflector: Reflector::new(thresholds),
            cancel,
        }
    }

    pub fn budget(&self) -> &TaskBudget {
        &self.budget
    }

    pub fn snapshot(&self) -> BudgetSnapshot {
        self.budget.snapshot()
    }

    /// 防线二 · 人类拍板「继续」后上调 Token 预算上限（转发给内置 TaskBudget）。
    pub fn add_token_budget(&mut self, extra: u64) {
        self.budget.add_token_budget(extra);
    }

    /// 轮前：取消检查 + 轮次 / 墙钟 / 金额判停（每进入一轮即 +1 轮）
    pub fn begin_round(&mut self) -> Result<(), StopSignal> {
        if let Some(c) = &self.cancel {
            if c.load(Ordering::SeqCst) {
                return Err(StopSignal {
                    reason: StopReason::Canceled,
                    message: "用户取消".to_string(),
                    exhausted: None,
                });
            }
        }
        if let BudgetVerdict::Exhausted(dim) = self.budget.tick_round() {
            return Err(exhausted_signal(dim, &self.budget.snapshot()));
        }
        Ok(())
    }

    /// 轮后：上游真给了 usage 才记账（不给就按 0，不用字符数估算），触顶立即给停信号
    pub fn on_usage(&mut self, usage: Option<Usage>) -> Option<StopSignal> {
        let usage = usage?;
        match self.budget.charge(usage) {
            BudgetVerdict::Exhausted(dim) => {
                Some(exhausted_signal(dim, &self.budget.snapshot()))
            }
            BudgetVerdict::Warning(ratio) => {
                eprintln!("[l6] 预算已用 {:.0}%", ratio * 100.0);
                None
            }
            BudgetVerdict::Ok => None,
        }
    }

    /// 有实质进展 / 完成：阶梯清零。
    pub fn on_working(&mut self) {
        self.reflector.on_success();
    }

    /// 失败：走升级阶梯；走到头（GiveUp）返回 Err，由 host 落成「上报用户」
    pub fn on_failure(
        &mut self,
        class: ErrorClass,
        key: &str,
        feedback: &str,
    ) -> Result<(Escalation, Reflection), StopSignal> {
        let (next, refl) = self.reflector.on_failure(class, key, feedback);
        if let Escalation::GiveUp(reason) = &next {
            return Err(StopSignal {
                reason: StopReason::GiveUp,
                message: reason.clone(),
                exhausted: None,
            });
        }
        Ok((next, refl))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage() -> Usage {
        Usage {
            prompt_tokens: 1_000,
            completion_tokens: 500,
        }
    }

    #[test]
    fn cancel_stops_before_first_round() {
        let flag = Arc::new(AtomicBool::new(true));
        let mut driver = Driver::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            Some(flag),
        );
        let signal = driver.begin_round().unwrap_err();
        assert_eq!(signal.reason, StopReason::Canceled);
        assert_eq!(driver.snapshot().spent.rounds, 0);
    }

    #[test]
    fn rounds_budget_hard_stops() {
        let mut limits = BudgetLimits::default();
        limits.max_rounds = 3;
        limits.max_tokens = 0;
        let mut driver = Driver::new(limits, ReflectThresholds::default(), None);
        for expected in 1..=3 {
            driver.begin_round().unwrap();
            assert_eq!(driver.snapshot().spent.rounds, expected);
            driver.on_working();
        }
        let signal = driver.begin_round().unwrap_err();
        assert_eq!(signal.reason, StopReason::BudgetExhausted);
        assert_eq!(signal.exhausted, Some(ExhaustedDim::Rounds));
        assert_eq!(driver.snapshot().spent.rounds, 3);
    }

    #[test]
    fn token_budget_hard_stops() {
        let mut limits = BudgetLimits::default();
        limits.max_rounds = 100;
        limits.max_tokens = 3_000;
        let mut driver = Driver::new(limits, ReflectThresholds::default(), None);
        assert!(driver.on_usage(Some(usage())).is_none());
        // 第二次累计 3000 / 3000，达到上限即停，不等到第三次超额。
        let signal = driver.on_usage(Some(usage())).unwrap();
        assert_eq!(signal.reason, StopReason::BudgetExhausted);
        assert_eq!(signal.exhausted, Some(ExhaustedDim::Tokens));
        assert_eq!(driver.snapshot().spent.total_tokens(), 3_000);
    }

    #[test]
    fn same_error_walks_ladder_then_gives_up() {
        let mut driver = Driver::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        );
        for _ in 0..4 {
            driver.begin_round().unwrap();
            driver
                .on_failure(ErrorClass::Compile, "main.cpp:3:类型不匹配", "error: 类型不匹配")
                .unwrap();
        }
        driver.begin_round().unwrap();
        let signal = driver
            .on_failure(ErrorClass::Compile, "main.cpp:3:类型不匹配", "error: 类型不匹配")
            .unwrap_err();
        assert_eq!(signal.reason, StopReason::GiveUp);
        assert!(signal.message.contains("连续 5 次"), "{}", signal.message);
    }

    #[test]
    fn progress_resets_ladder() {
        let mut driver = Driver::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        );
        driver.begin_round().unwrap();
        driver
            .on_failure(ErrorClass::Compile, "same", "旧错误")
            .unwrap();
        driver.on_working();
        driver.begin_round().unwrap();
        let (next, reflection) = driver
            .on_failure(ErrorClass::Compile, "same", "新错误")
            .unwrap();
        assert_eq!(next, Escalation::Continue);
        assert_eq!(reflection.streak, 1, "实质进展后同一错误应从第一级重新计数");
    }
}
