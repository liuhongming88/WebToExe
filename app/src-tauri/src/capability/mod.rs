//! Execution Capability Pod —— 任务执行能力容器（内建实现，不依赖外部插件）。
//!
//! 借鉴 DeepSeek Harness（dsh）「everything is a plugin」的 capability 思想，但全部
//! **内建于本平台**，不装外部插件。对外以小接口（[`Capability`]）+ 调度（[`TaskRunner`]）
//! 为深模块边界；复杂实现藏在 capability 内部。

pub mod capability;
pub mod task_plan;
pub mod task_runner;

pub use capability::{Capability, CapabilityContext, CapabilityOutcome, LoopCapability, RoundPhase, LOOP_CAPABILITY_ID};
pub use task_plan::{build_task_plan, PlanTask, TaskPlan};
pub use task_runner::TaskRunner;
