//! LoopKernel：唯一权威循环（L6 P0）
//!
//! 现状问题：平台有两套循环（前端 `agent.ts` 工具循环 maxTurns=6，Rust `brain.rs`
//! 主脑协议循环 max_turns=8），两套上限两套失败处理，改一处漏一处。
//!
//! 本内核只负责三件事，其余全部由 host 注入：
//!   1. 记账（`TaskBudget`）；
//!   2. 判停（预算耗尽 / 取消）；
//!   3. 给升级指令（`Reflector` 的阶梯）。
//!
//! 内核**不解析动作、不编译、不调模型**——那是 host 的职责。所以它是纯逻辑，
//! 能被单测、能复用给未来的 PM / Coder / QA 每个角色各跑一份。
#![allow(dead_code)]

pub mod budget;
pub mod config;
pub mod ledger;
pub mod reflect;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use budget::{BudgetLimits, BudgetSnapshot, BudgetVerdict, ExhaustedDim, TaskBudget, Usage};
use reflect::{ErrorClass, Escalation, ReflectThresholds, Reflection, Reflector};

/// 循环停止原因
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    /// 正常完成（finish 或编译通过）
    Finished,
    /// 预算耗尽
    BudgetExhausted,
    /// 阶梯走到头，上报用户
    GiveUp,
    /// 用户取消
    Canceled,
    /// host 报错（模型不可达 / 内部错误）
    Error,
}

impl StopReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            StopReason::Finished => "finished",
            StopReason::BudgetExhausted => "budgetExhausted",
            StopReason::GiveUp => "giveUp",
            StopReason::Canceled => "canceled",
            StopReason::Error => "error",
        }
    }
}

/// 一次失败
#[derive(Debug, Clone)]
pub struct Failure {
    pub class: ErrorClass,
    /// 归一化错误键（同错跨轮次必须一致，否则阶梯升不上去）
    pub key: String,
    /// 回灌给模型的反馈文本
    pub feedback: String,
}

/// 单步结果
#[derive(Debug, Clone)]
pub enum StepOutcome {
    /// 任务完成（finish / 编译通过）
    Done(String),
    /// 正常推进（写码、读文件、换环境）
    Working,
    /// 失败，需要反思
    Failed(Failure),
}

/// host 协议：把「调模型 / 执行一步」注入内核
pub trait LoopHost {
    /// 调一次模型。`feedback` 是上一轮失败反馈，`esc` 是升级指令，`budget` 用于按档位选模型。
    /// 返回本轮 usage（上游不给就返回 None，记账按 0 处理）。
    fn call_model(
        &mut self,
        feedback: Option<&str>,
        esc: &Escalation,
        budget: &TaskBudget,
    ) -> Result<Option<Usage>, KernelError>;

    /// 解析上一轮模型文本 → 执行动作 → 必要时编译，返回本步结果
    fn step(&mut self) -> Result<StepOutcome, KernelError>;
}

/// 内核错误（host 侧失败统一收口，不向外抛 panic）
#[derive(Debug, Clone)]
pub struct KernelError {
    pub message: String,
}

impl KernelError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for KernelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// 循环结果
#[derive(Debug, Clone)]
pub struct KernelOutcome {
    pub ok: bool,
    pub rounds: u32,
    pub message: String,
    pub stop_reason: StopReason,
    pub exhausted: Option<ExhaustedDim>,
    pub reflections: Vec<Reflection>,
    pub snapshot: BudgetSnapshot,
}

/// 内核
pub struct LoopKernel<H: LoopHost> {
    host: H,
    budget: TaskBudget,
    reflector: Reflector,
    cancel: Option<Arc<AtomicBool>>,
}

impl<H: LoopHost> LoopKernel<H> {
    pub fn new(host: H, limits: BudgetLimits) -> Self {
        Self {
            host,
            budget: TaskBudget::new(limits),
            reflector: Reflector::new(ReflectThresholds::default()),
            cancel: None,
        }
    }

    pub fn with_thresholds(mut self, t: ReflectThresholds) -> Self {
        self.reflector = Reflector::new(t);
        self
    }

    pub fn with_cancel(mut self, flag: Arc<AtomicBool>) -> Self {
        self.cancel = Some(flag);
        self
    }

    pub fn budget(&self) -> &TaskBudget {
        &self.budget
    }

    pub fn reflector(&self) -> &Reflector {
        &self.reflector
    }

    pub fn host_mut(&mut self) -> &mut H {
        &mut self.host
    }

    /// 跑循环。只在四种情况返回：完成 / 预算耗尽 / 阶梯到头上报 / 取消 / host 报错。
    pub fn run(&mut self) -> KernelOutcome {
        let mut feedback: Option<String> = None;
        let mut esc = Escalation::Continue;

        loop {
            if let Some(c) = &self.cancel {
                if c.load(Ordering::SeqCst) {
                    return self.outcome(
                        StopReason::Canceled,
                        "用户取消".to_string(),
                        None,
                    );
                }
            }

            // 1. 记账判停（轮次在进入本轮时 +1）
            if let BudgetVerdict::Exhausted(dim) = self.budget.tick_round() {
                return self.outcome(
                    StopReason::BudgetExhausted,
                    format!("预算耗尽（{dim:?}），已停止"),
                    Some(dim),
                );
            }

            // 2. 调模型 + 按 usage 记账
            match self
                .host
                .call_model(feedback.as_deref(), &esc, &self.budget)
            {
                Ok(usage) => {
                    if let Some(u) = usage {
                        if let BudgetVerdict::Exhausted(dim) = self.budget.charge(u) {
                            return self.outcome(
                                StopReason::BudgetExhausted,
                                format!("预算耗尽（{dim:?}），已停止"),
                                Some(dim),
                            );
                        }
                    }
                }
                Err(e) => {
                    return self.outcome(StopReason::Error, e.message, None);
                }
            }

            // 3. 执行一步
            match self.host.step() {
                Ok(StepOutcome::Done(msg)) => {
                    // 有实质进展/完成 → 阶梯清零（避免下一次失败还背旧账）
                    self.reflector.on_success();
                    return self.outcome(StopReason::Finished, msg, None);
                }
                Ok(StepOutcome::Working) => {
                    // 正常推进（写码/读文件/换环境）视为进展，阶梯清零
                    self.reflector.on_success();
                    feedback = None;
                    esc = Escalation::Continue;
                }
                Ok(StepOutcome::Failed(f)) => {
                    let (next, _refl) =
                        self.reflector
                            .on_failure(f.class, &f.key, &f.feedback);
                    if let Escalation::GiveUp(reason) = next {
                        return self.outcome(StopReason::GiveUp, reason, None);
                    }
                    esc = next;
                    feedback = Some(f.feedback);
                }
                Err(e) => {
                    return self.outcome(StopReason::Error, e.message, None);
                }
            }
        }
    }

    fn outcome(
        &self,
        stop_reason: StopReason,
        message: String,
        exhausted: Option<ExhaustedDim>,
    ) -> KernelOutcome {
        let snapshot = self.budget.snapshot();
        KernelOutcome {
            ok: stop_reason == StopReason::Finished,
            rounds: snapshot.spent.rounds,
            message,
            stop_reason,
            exhausted,
            reflections: self.reflector.reflections().to_vec(),
            snapshot,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 可编排的假 host：按计划返回结果，验证内核行为（不依赖任何真实模型/编译器）
    struct MockHost {
        plan: Vec<StepOutcome>,
        calls: usize,
    }

    impl MockHost {
        fn new(plan: Vec<StepOutcome>) -> Self {
            Self { plan, calls: 0 }
        }
    }

    impl LoopHost for MockHost {
        fn call_model(
            &mut self,
            _feedback: Option<&str>,
            _esc: &Escalation,
            _budget: &TaskBudget,
        ) -> Result<Option<Usage>, KernelError> {
            self.calls += 1;
            Ok(Some(Usage {
                prompt_tokens: 1_000,
                completion_tokens: 500,
            }))
        }

        fn step(&mut self) -> Result<StepOutcome, KernelError> {
            let idx = self.calls.saturating_sub(1);
            match self.plan.get(idx) {
                Some(o) => Ok(o.clone()),
                None => Ok(StepOutcome::Done("完成".into())),
            }
        }
    }

    fn fail() -> StepOutcome {
        StepOutcome::Failed(Failure {
            class: ErrorClass::Compile,
            key: "a.cpp:3:类型不匹配".into(),
            feedback: "error: 类型不匹配".into(),
        })
    }

    #[test]
    fn completes_on_done() {
        let mut k = LoopKernel::new(MockHost::new(vec![StepOutcome::Working, StepOutcome::Done("ok".into())]), BudgetLimits::default());
        let out = k.run();
        assert!(out.ok);
        assert_eq!(out.stop_reason, StopReason::Finished);
        assert_eq!(out.reflections.len(), 0);
    }

    #[test]
    fn same_error_walks_ladder_then_keeps_working() {
        // 5 次同错：第 5 次触发 GiveUp
        let plan = vec![fail(), fail(), fail(), fail(), fail()];
        let mut k = LoopKernel::new(MockHost::new(plan), BudgetLimits::default());
        let out = k.run();
        assert_eq!(out.stop_reason, StopReason::GiveUp);
        assert!(!out.ok);
        assert_eq!(out.reflections.len(), 5);
        assert!(out.message.contains("连续 5 次"), "{}", out.message);
    }

    #[test]
    fn rounds_budget_hard_stops() {
        let mut lim = BudgetLimits::default();
        lim.max_rounds = 3;
        lim.max_tokens = 0; // 本用例只测轮次
        let plan: Vec<StepOutcome> = (0..10).map(|_| StepOutcome::Working).collect();
        let mut k = LoopKernel::new(MockHost::new(plan), lim);
        let out = k.run();
        assert_eq!(out.stop_reason, StopReason::BudgetExhausted);
        assert_eq!(out.exhausted, Some(ExhaustedDim::Rounds));
        assert_eq!(out.rounds, 3, "用满 3 轮后第 4 次进入被拒，不多跑");
    }

    #[test]
    fn token_budget_hard_stops() {
        let mut lim = BudgetLimits::default();
        lim.max_rounds = 100;
        lim.max_tokens = 3_000; // 每轮 1500 → 第 3 轮触顶
        let plan: Vec<StepOutcome> = (0..10).map(|_| StepOutcome::Working).collect();
        let mut k = LoopKernel::new(MockHost::new(plan), lim);
        let out = k.run();
        assert_eq!(out.stop_reason, StopReason::BudgetExhausted);
        assert_eq!(out.exhausted, Some(ExhaustedDim::Tokens));
    }

    #[test]
    fn cancel_stops_immediately() {
        let flag = Arc::new(AtomicBool::new(true));
        let mut k = LoopKernel::new(MockHost::new(vec![StepOutcome::Working]), BudgetLimits::default())
            .with_cancel(flag);
        let out = k.run();
        assert_eq!(out.stop_reason, StopReason::Canceled);
        assert_eq!(out.rounds, 0);
    }

    #[test]
    fn recovery_after_change_strategy_resets_ladder() {
        // 同错 2 次（触发换策略）→ 成功 → 阶梯清零
        let plan = vec![fail(), fail(), StepOutcome::Done("修好了".into())];
        let mut k = LoopKernel::new(MockHost::new(plan), BudgetLimits::default());
        let out = k.run();
        assert!(out.ok);
        assert_eq!(out.reflections.len(), 2, "两次失败各留一条反思");
        assert_eq!(k.reflector().streak(), 0);
    }
}
