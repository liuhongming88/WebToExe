//! TaskRunner：Capability Pod 的调度器（深模块入口）。
//!
//! 小接口：`register` + `run(id, ctx) -> Option<CapabilityOutcome>`。
//! 复杂度藏在 capability 实现里；调度器只做「按 id 取能力 → 调 execute → 收 outcome」。

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;

use super::capability::{Capability, CapabilityContext, CapabilityOutcome};

pub struct TaskRunner {
    capabilities: Mutex<HashMap<String, Box<dyn Capability>>>,
}

impl TaskRunner {
    pub fn new() -> Self {
        Self { capabilities: Mutex::new(HashMap::new()) }
    }

    /// 注册 capability。id 由 capability 自身返回；重复注册覆盖。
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

    pub fn len(&self) -> usize {
        self.capabilities.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.capabilities.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
}

impl Default for TaskRunner {
    fn default() -> Self { Self::new() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capability::capability::{CapabilityContext, CapabilityOutcome, Capability};

    struct EchoCapability;
    impl Capability for EchoCapability {
        fn id(&self) -> &'static str { "echo" }
        fn execute(&mut self, ctx: &CapabilityContext) -> CapabilityOutcome {
            CapabilityOutcome { capability_id: "echo".into(), ok: true, detail: format!("echo:{}", ctx.task_id), stop: None }
        }
    }

    fn echo_ctx(task_id: &str) -> CapabilityContext {
        CapabilityContext { task_id: task_id.into(), capability_id: "echo".into(), payload: Value::Null, cancel: None, usage: None }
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
}
