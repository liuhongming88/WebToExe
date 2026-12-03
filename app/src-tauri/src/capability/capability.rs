//! Execution capability 接口 + 内置实现（L6/L7 循环能力）。
//!
//! 深模块边界：对外只有 [`Capability`]（小接口）+ [`CapabilityOutcome`]（结果），
//! 预算判停/账本/升级阶梯的复杂逻辑藏在 [`LoopCapability`] 内部。
//! NL 交互层（意图判定/提示词/动作生成）不经过这里，只在 host（brain）侧消费 outcome。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde_json::Value;

use crate::kernel::budget::{BudgetLimits, TaskBudget, Usage};
use crate::kernel::reflect::ReflectThresholds;
use crate::kernel::StopSignal;

/// 执行能力上下文：task runner 把任务推进来，能力按 capability_id 取实现。
#[derive(Debug, Clone)]
pub struct CapabilityContext {
    pub task_id: String,
    pub capability_id: String,
    pub payload: Value,
    pub cancel: Option<Arc<AtomicBool>>,
    /// 本轮上游 usage（L6 记账用）。
    pub usage: Option<Usage>,
}

/// 执行能力结果：ok + detail + 是否需要停止（StopSignal）。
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
    fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome;
}

/// L6/L7 循环能力：封装 `kernel::Driver` + `TaskBudget` 的「轮前→轮后→判停」编排。
///
/// 职责：begin_round（cancel/预算判停）→ on_usage（记账/触顶）。
/// 有进展清零 / 失败升级阶梯 / ledger 落账由 host（brain）保留，避免能力层越权。
pub struct LoopCapability {
    driver: crate::kernel::Driver,
    meter: TaskBudget,
}

impl LoopCapability {
    pub fn new(limits: BudgetLimits, thresholds: ReflectThresholds, cancel: Option<Arc<AtomicBool>>) -> Self {
        Self {
            driver: crate::kernel::Driver::new(limits, thresholds, cancel),
            meter: TaskBudget::new(limits),
        }
    }
}

impl Capability for LoopCapability {
    fn id(&self) -> &'static str {
        "loop"
    }

    fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome {
        // —— 轮前：cancel 检查 + 轮次/墙钟/金额判停（每轮 +1 轮）——
        let stop = self.driver.begin_round();
        if let Err(sig) = stop {
            return CapabilityOutcome { capability_id: "loop".into(), ok: false, detail: sig.message.clone(), stop: Some(sig) };
        }
        // —— 轮后：上游 usage 记账 + 触顶；L6 关闭时走独立 meter 只记账不判停。
        let stop = self.driver.on_usage(ctx.usage.clone());
        if let Some(sig) = stop {
            return CapabilityOutcome { capability_id: "loop".into(), ok: false, detail: sig.message.clone(), stop: Some(sig) };
        }
        let _ = self.meter.tick_round();
        if let Some(u) = ctx.usage.clone() {
            let _ = self.meter.charge(u);
        }
        CapabilityOutcome { capability_id: "loop".into(), ok: true, detail: "round-ok".into(), stop: None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> CapabilityContext {
        CapabilityContext {
            task_id: "t-1".into(),
            capability_id: "loop".into(),
            payload: serde_json::json!({}),
            cancel: None,
            usage: None,
        }
    }

    fn loop_cap() -> LoopCapability {
        LoopCapability::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        )
    }

    #[test]
    fn loop_cap_returns_ok_on_clean_round_without_usage() {
        let mut cap = loop_cap();
        let out = cap.execute(&ctx());
        assert_eq!(out.capability_id, "loop");
        assert!(out.ok);
        assert!(out.stop.is_none());
        assert_eq!(out.detail, "round-ok");
    }

    #[test]
    fn loop_cap_reports_stop_when_budget_exhausts() {
        let mut cap = loop_cap();
        let ctx = CapabilityContext { task_id: "t-2".into(), capability_id: "loop".into(), payload: serde_json::json!({}), cancel: None, usage: Some(Usage { prompt_tokens: 1_000_000, completion_tokens: 900_000 }) };
        let out = cap.execute(&ctx);
        assert!(!out.ok);
        assert!(out.stop.is_some());
    }
}
