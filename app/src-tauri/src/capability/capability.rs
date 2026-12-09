//! Execution capability 接口 + 内置实现（L6/L7 循环能力）。
//!
//! 深模块边界：对外只有 [`Capability`]（小接口）+ [`CapabilityOutcome`]（结果），
//! 预算判停/账本/升级阶梯的复杂逻辑藏在 [`LoopCapability`] 内部。
//! NL 交互层（意图判定/提示词/动作生成）不经过这里，只在 host（brain）侧消费 outcome。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde_json::Value;

use crate::kernel::budget::{BudgetLimits, BudgetSnapshot, Usage};
use crate::kernel::reflect::{ErrorClass, Escalation, Reflection, ReflectThresholds};
use crate::kernel::StopSignal;

/// Capability Pod 内置 loop capability 的稳定 id。
pub const LOOP_CAPABILITY_ID: &str = "loop";

/// 执行阶段：轮前（Begin）/ 轮后（Settle）。
///
/// - `Begin`：进入新一轮 → 走 cancel + 预算（轮次/墙钟/金额）判停（每轮 +1 轮）。
/// - `Settle`：本轮模型调用结束并拿到上游 usage → 走 usage 记账 + 触顶判停。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoundPhase {
    Begin,
    Settle,
}

/// Execution capability 上下文：task runner 把任务推进来，能力按 capability_id 取实现。
#[derive(Debug, Clone)]
pub struct CapabilityContext {
    pub task_id: String,
    pub capability_id: String,
    pub payload: Value,
    pub cancel: Option<Arc<AtomicBool>>,
    /// 本轮上游 usage（L6 记账用；Begin 阶段传 None）。
    pub usage: Option<Usage>,
    /// 执行阶段：Begin = 轮前判停，Settle = 轮后记账。
    pub phase: RoundPhase,
}

/// Execution capability 结果：ok + detail + 是否需要停止（StopSignal）。
#[derive(Debug, Clone)]
pub struct CapabilityOutcome {
    pub capability_id: String,
    pub ok: bool,
    pub detail: String,
    pub stop: Option<StopSignal>,
}

/// Execution capability 接口（深模块：小接口 + 深实现）。
pub trait Capability: Send + Sync {
    fn id(&self) -> &'static str;

    /// 执行一次 capability 步骤，返回该步骤是否被停止。
    fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome;

    /// 人类拍板「继续」→ 上调 Token 预算上限（默认 no-op；loop capability 覆写）。
    fn approve_token_budget(&mut self, _extra: u64) {}

    /// capability 当前预算快照（默认 None；loop capability 覆写，供 host 账本 / HUD 消费）。
    fn snapshot(&self) -> Option<BudgetSnapshot> {
        None
    }

    /// 真进展 → 清零反射阶梯（默认 no-op）。
    fn on_working(&mut self) {}

    /// 失败 → 升级阶梯；走到 GiveUp 时 capability 返回 Err-stop（默认：直接继续）。
    fn on_failure(
        &mut self,
        class: ErrorClass,
        _key: &str,
        _feedback: &str,
    ) -> Result<(Escalation, Reflection), StopSignal> {
        Ok((
            Escalation::Continue,
            Reflection {
                error_class: class,
                diagnosis: String::new(),
                hypothesis: String::new(),
                next_step: String::new(),
                streak: 0,
            },
        ))
    }
}

/// L6/L7 循环能力：封装 `kernel::Driver` 的「Begin（轮前判停）→ Settle（usage 记账/触顶）
/// → 进展清零 / 失败升级阶梯」编排。
///
/// 职责：Begin（cancel/预算判停）→ Settle（usage 记账/触顶）；有进展清零 / 失败升级阶梯由
/// 本能力经 Driver 的反射器执行，账本落账 / 上报 / 人类拍板仍由 host（brain）保留，
/// 避免能力层越权。
pub struct LoopCapability {
    driver: crate::kernel::Driver,
}

impl LoopCapability {
    pub fn new(limits: BudgetLimits, thresholds: ReflectThresholds, cancel: Option<Arc<AtomicBool>>) -> Self {
        Self {
            driver: crate::kernel::Driver::new(limits, thresholds, cancel),
        }
    }
}

impl Capability for LoopCapability {
    fn id(&self) -> &'static str {
        "loop"
    }

    fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome {
        // ——
        // Begin：cancel / 预算（轮次/墙钟/金额）判停（每轮 +1 轮）。
        // Settle：上游 usage 记账 + 触顶；Begin 阶段 usage 恒为 None，无需记账。
        let stop: Option<StopSignal> = match ctx.phase {
            RoundPhase::Begin => self.driver.begin_round().err(),
            RoundPhase::Settle => self.driver.on_usage(ctx.usage.clone()),
        };
        if let Some(sig) = stop {
            return CapabilityOutcome {
                capability_id: "loop".into(),
                ok: false,
                detail: sig.message.clone(),
                stop: Some(sig),
            };
        }
        CapabilityOutcome { capability_id: "loop".into(), ok: true, detail: "round-ok".into(), stop: None }
    }

    fn approve_token_budget(&mut self, extra: u64) {
        self.driver.add_token_budget(extra);
    }

    fn snapshot(&self) -> Option<BudgetSnapshot> {
        Some(self.driver.snapshot())
    }

    fn on_working(&mut self) {
        self.driver.on_working();
    }

    fn on_failure(
        &mut self,
        class: ErrorClass,
        key: &str,
        feedback: &str,
    ) -> Result<(Escalation, Reflection), StopSignal> {
        self.driver.on_failure(class, key, feedback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(phase: RoundPhase, usage: Option<Usage>) -> CapabilityContext {
        CapabilityContext {
            task_id: "t-1".into(),
            capability_id: "loop".into(),
            payload: serde_json::json!({}),
            cancel: None,
            usage,
            phase,
        }
    }

    fn loop_cap() -> LoopCapability {
        LoopCapability::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        )
    }

    fn tight_round_cap(max_rounds: u32) -> LoopCapability {
        let mut limits = BudgetLimits::default();
        limits.max_rounds = max_rounds;
        LoopCapability::new(limits, ReflectThresholds::default(), None)
    }

    #[test]
    fn loop_cap_clean_begin_round_ok() {
        let mut cap = loop_cap();
        let out = cap.execute(&ctx(RoundPhase::Begin, None));
        assert_eq!(out.capability_id, "loop");
        assert!(out.ok);
        assert!(out.stop.is_none());
        assert_eq!(out.detail, "round-ok");
    }

    #[test]
    fn loop_cap_settle_reports_stop_when_budget_exhausts() {
        let mut cap = loop_cap();
        let settle_ctx = CapabilityContext {
            task_id: "t-2".into(),
            capability_id: "loop".into(),
            payload: serde_json::json!({}),
            cancel: None,
            usage: Some(Usage { prompt_tokens: 1_000_000, completion_tokens: 900_000 }),
            phase: RoundPhase::Settle,
        };
        let out = cap.execute(&settle_ctx);
        assert!(!out.ok);
        let sig = out.stop.expect("耗尽时必须携带 StopSignal");
        assert_eq!(sig.exhausted, Some(crate::kernel::budget::ExhaustedDim::Tokens));
    }

    #[test]
    fn loop_cap_begin_stops_on_rounds_exhausted() {
        let mut cap = tight_round_cap(1);
        assert!(cap.execute(&ctx(RoundPhase::Begin, None)).ok);
        let out = cap.execute(&ctx(RoundPhase::Begin, None));
        assert!(!out.ok);
        let sig = out.stop.expect("超轮次必须携带 StopSignal");
        assert_eq!(sig.reason, crate::kernel::StopReason::BudgetExhausted);
        assert_eq!(sig.exhausted, Some(crate::kernel::budget::ExhaustedDim::Rounds));
    }

    #[test]
    fn loop_cap_settle_charges_tokens_and_snapshot_exposes_spent() {
        let mut cap = loop_cap();
        let out = cap.execute(&ctx(RoundPhase::Settle, Some(Usage { prompt_tokens: 100, completion_tokens: 50 })));
        assert!(out.ok);
        let snap = cap.snapshot().expect("loop capability 必须提供预算快照");
        assert_eq!(snap.spent.total_tokens(), 150);
    }

    #[test]
    fn loop_cap_approve_token_budget_raises_cap() {
        let mut cap = loop_cap();
        cap.approve_token_budget(100_000);
        let snap = cap.snapshot().expect("loop capability 必须提供预算快照");
        assert_eq!(snap.limits.max_tokens, 400_000);
    }

    #[test]
    fn loop_cap_on_failure_then_on_working_resets_streak() {
        let mut cap = loop_cap();
        let _ = cap.on_failure(ErrorClass::Compile, "src/main.cpp:3:类型不匹配", "error: 类型不匹配");
        let _ = cap.on_failure(ErrorClass::Compile, "src/main.cpp:3:类型不匹配", "error: 类型不匹配");
        cap.on_working();
        let (esc, refl) = cap
            .on_failure(ErrorClass::Compile, "src/main.cpp:3:类型不匹配", "error: 类型不匹配")
            .unwrap();
        assert!(matches!(esc, Escalation::Continue));
        assert_eq!(refl.streak, 1);
    }
}
