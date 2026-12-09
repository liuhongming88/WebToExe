//! TaskRunner：Capability Pod 的调度器（深模块入口）。
//!
//! 小接口：`register` + `run(id, ctx) -> Option<CapabilityOutcome>`。
//! 复杂度藏在 capability 实现里；调度器只做「按 id 取能力 → 调 execute → 收 outcome」。
//!
//! 同时提供 host（brain）侧对 capability 的运维入口：`run_loop` / `approve_token_budget` /
//! `snapshot` / `on_working` / `on_failure`，预算判停、记账、反射、人类拍板全部收敛到调度层。

use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::kernel::budget::{BudgetSnapshot, Usage};
use crate::kernel::reflect::{ErrorClass, Escalation, Reflection};
use crate::kernel::{StopReason, StopSignal};

use super::capability::{
    Capability, CapabilityContext, CapabilityOutcome, RoundPhase, LOOP_CAPABILITY_ID,
};

pub struct TaskRunner {
    capabilities: Mutex<HashMap<String, Box<dyn Capability>>>,
}

impl TaskRunner {
    pub fn new() -> Self {
        Self { capabilities: Mutex::new(HashMap::new()) }
    }

    /// 注册 capability。id 由 capability 自己返回；重复注册覆盖。
    pub fn register(&self, cap: Box<dyn Capability>) {
        let mut map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        let id = cap.id().to_string();
        map.insert(id, cap);
    }

    /// 按 capability id 执行；未知 id → None（表示未注册/未实现）。
    pub fn run(&self, capability_id: &str, ctx: &CapabilityContext) -> Option<CapabilityOutcome> {
        let mut map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        let cap = map.get_mut(capability_id)?;
        Some(cap.execute(ctx))
    }

    /// Capability Pod「执行层」标准入口：以内置 loop capability 执行一轮编排
    /// （`phase` 决定是 Begin 轮前判停 / Settle 轮后记账）。
    pub fn run_loop(
        &self,
        task_id: &str,
        payload: &Value,
        cancel: Option<Arc<AtomicBool>>,
        usage: Option<Usage>,
        phase: RoundPhase,
    ) -> Option<CapabilityOutcome> {
        let ctx = CapabilityContext {
            task_id: task_id.to_string(),
            capability_id: LOOP_CAPABILITY_ID.to_string(),
            payload: payload.clone(),
            cancel,
            usage,
            phase,
        };
        self.run(LOOP_CAPABILITY_ID, &ctx)
    }

    /// 人类拍板「继续」→ 上调 Token 预算上限（转发给对应 capability）。
    pub fn approve_token_budget(&self, capability_id: &str, extra: u64) -> bool {
        let mut map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cap) = map.get_mut(capability_id) {
            cap.approve_token_budget(extra);
        }
        true
    }

    /// capability 当前预算快照（host 账本 / HUD 消费；loop → Some，其他 → None）。
    pub fn snapshot(&self, capability_id: &str) -> Option<BudgetSnapshot> {
        let map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        let cap = map.get(capability_id)?;
        cap.snapshot()
    }

    /// 真进展 → 清零反射阶梯。
    pub fn on_working(&self, capability_id: &str) {
        let mut map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cap) = map.get_mut(capability_id) {
            cap.on_working();
        }
    }

    /// 失败 → 升级阶梯（可能 Err/GiveUp）。
    pub fn on_failure(
        &self,
        capability_id: &str,
        class: ErrorClass,
        key: &str,
        feedback: &str,
    ) -> Result<(Escalation, Reflection), StopSignal> {
        let mut map = self.capabilities.lock().unwrap_or_else(|e| e.into_inner());
        let cap = map.get_mut(capability_id).ok_or_else(|| {
            StopSignal {
                reason: StopReason::GiveUp,
                message: format!("Capability Pod 未注册 capability {capability_id}"),
                exhausted: None,
            }
        })?;
        cap.on_failure(class, key, feedback)
    }

    pub fn len(&self) -> usize {
        self.capabilities.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.capabilities.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
}

impl Default for TaskRunner {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capability::capability::{CapabilityContext, CapabilityOutcome, Capability};
    use crate::kernel::budget::{BudgetLimits, Usage};
    use crate::kernel::reflect::ReflectThresholds;

    struct EchoCapability;
    impl Capability for EchoCapability {
        fn id(&self) -> &'static str {
            "echo"
        }
        fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome {
            CapabilityOutcome {
                capability_id: "echo".into(),
                ok: true,
                detail: format!("echo:{}", ctx.task_id),
                stop: None,
            }
        }
    }

    fn echo_ctx(task_id: &str) -> CapabilityContext {
        CapabilityContext {
            task_id: task_id.into(),
            capability_id: "echo".into(),
            payload: Value::Null,
            cancel: None,
            usage: None,
            phase: RoundPhase::Begin,
        }
    }

    #[test]
    fn task_runner_unknown_capability_returns_none() {
        let runner = TaskRunner::new();
        assert!(runner.run("missing", &echo_ctx("t")).is_none());
    }

    #[test]
    fn task_runner_registered_capability_executes() {
        let runner = TaskRunner::new();
        runner.register(Box::new(EchoCapability));
        let out = runner.run("echo", &echo_ctx("t-echo")).unwrap();
        assert!(out.ok);
        assert_eq!(out.detail, "echo:t-echo");
    }

    #[test]
    fn task_runner_len_and_is_empty() {
        let runner = TaskRunner::new();
        assert!(runner.is_empty());
        assert_eq!(runner.len(), 0);
    }

    #[test]
    fn task_runner_run_loop_executes_builtin_loop_capability() {
        let runner = TaskRunner::new();
        runner.register(Box::new(crate::capability::capability::LoopCapability::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        )));
        // Settle + 超大 usage → loop capability 应判停（Token 耗尽）。
        let out = runner
            .run_loop(
                "t-loop",
                &serde_json::json!({}),
                None,
                Some(Usage { prompt_tokens: 1_000_000, completion_tokens: 900_000 }),
                RoundPhase::Settle,
            )
            .expect("loop capability 已注册");
        assert!(!out.ok);
        assert!(out.stop.is_some());
    }

    #[test]
    fn task_runner_approve_and_snapshot_delegate_to_capability() {
        let runner = TaskRunner::new();
        runner.register(Box::new(crate::capability::capability::LoopCapability::new(
            BudgetLimits::default(),
            ReflectThresholds::default(),
            None,
        )));
        assert!(runner.approve_token_budget("loop", 100_000));
        let snap = runner.snapshot("loop").expect("loop capability 必须提供预算快照");
        assert_eq!(snap.limits.max_tokens, 400_000);
        runner.on_working("loop");
        assert!(runner.on_failure("loop", ErrorClass::Compile, "k", "e").is_ok());
    }
}
