//! 意图任务编排计划（P2：意图层 → Capability Pod 的结构化桥梁）。
//!
//! 背景：12-03 引入 Execution Capability Pod（TaskRunner/LoopCapability）后，
//! 预算判停/记账/反射已收敛到能力舱，但 NL 交互层（副脑输出的 tasks[]）仍只是
//! prompt 文本，没享受这次执行层收敛——「理解对了但执行层看不到步骤结构」。
//!
//! 本模块提供一个纯函数桥梁：把副脑解析出的 tasks（id/title/goal/action/depends_on/
//! acceptance/inputs/outputs）转成**拓扑排序后的可执行计划**，并检测循环依赖、
//! 悬空依赖。产物是可序列化的 [`TaskPlan`]，可供 TaskRunner 作为 payload 消费，
//! 也可写入 trace 做「理解→执行→验收」同源可解释。
//!
//! 零 I/O、零全局状态、可离线单测。

use std::collections::{HashMap, HashSet, VecDeque};

use serde::{Deserialize, Serialize};

/// 编排期任务（与 brain::IntentTask 字段对齐，但独立定义以避免 capability 反向依赖 brain）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanTask {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub action: String,
    #[serde(default, alias = "dependsOn", alias = "depends_on")]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub acceptance: Vec<String>,
}

/// 编排计划：拓扑序的步骤 + 全局验收清单 + 健康诊断。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TaskPlan {
    /// 按依赖顺序排列的步骤 id
    pub order: Vec<String>,
    /// 每步的完整信息（按 order 顺序）
    pub steps: Vec<PlanTask>,
    /// 汇总的验收项（去重、保序）
    pub acceptance: Vec<String>,
    /// 循环依赖涉及的步骤 id（非空表示计划不可执行）
    pub cycles: Vec<String>,
    /// 引用了不存在步骤的依赖（悬空依赖）
    pub dangling: Vec<String>,
}

impl TaskPlan {
    /// 计划是否可安全执行：无循环、无悬空依赖。
    pub fn is_executable(&self) -> bool {
        self.cycles.is_empty() && self.dangling.is_empty()
    }
}

/// 把意图 tasks 转成编排计划。
///
/// 行为：
/// - 空 id 用 `step-{序号}` 兜底；重复 id 只保留第一个（避免依赖歧义）；
/// - 拓扑排序（Kahn），同层按输入顺序稳定输出；
/// - 循环依赖：剩余入度>0 的步骤全部记入 `cycles`，不进入 `order`；
/// - 悬空依赖（depends_on 指向不存在的 id）记入 `dangling`，并从依赖图中忽略；
/// - acceptance 汇总去重保序。
pub fn build_task_plan(tasks: &[PlanTask]) -> TaskPlan {
    let mut steps: Vec<PlanTask> = Vec::new();
    let mut seen = HashSet::new();
    for (i, t) in tasks.iter().enumerate() {
        let mut task = t.clone();
        if task.id.trim().is_empty() {
            task.id = format!("step-{}", i + 1);
        }
        if !seen.insert(task.id.clone()) {
            continue;
        }
        steps.push(task);
    }

    let ids: HashSet<String> = steps.iter().map(|s| s.id.clone()).collect();
    let mut dangling: Vec<String> = Vec::new();
    let index: HashMap<String, usize> = steps
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.clone(), i))
        .collect();

    // 邻接表 + 入度：dep -> 依赖它的步骤（dep 必须先执行）
    let mut indegree = vec![0usize; steps.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); steps.len()];
    for (i, step) in steps.iter().enumerate() {
        for dep in &step.depends_on {
            if !ids.contains(dep) {
                dangling.push(dep.clone());
                continue;
            }
            if let Some(&di) = index.get(dep) {
                if di == i {
                    continue; // 自环按循环处理，不重复记 dangling
                }
                indegree[i] += 1;
                dependents[di].push(i);
            }
        }
    }
    dangling.sort();
    dangling.dedup();

    // Kahn 拓扑排序，同层按输入顺序（用 VecDeque + 入度为 0 的初始序列保证稳定）
    let mut queue: VecDeque<usize> = (0..steps.len()).filter(|&i| indegree[i] == 0).collect();
    let mut order_idx: Vec<usize> = Vec::new();
    while let Some(i) = queue.pop_front() {
        order_idx.push(i);
        for &next in &dependents[i] {
            indegree[next] -= 1;
            if indegree[next] == 0 {
                queue.push_back(next);
            }
        }
    }

    let mut cycles: Vec<String> = (0..steps.len())
        .filter(|&i| indegree[i] > 0)
        .map(|i| steps[i].id.clone())
        .collect();
    cycles.sort();

    let order: Vec<String> = order_idx.iter().map(|&i| steps[i].id.clone()).collect();
    let ordered_steps: Vec<PlanTask> = order_idx.iter().map(|&i| steps[i].clone()).collect();

    let mut acceptance: Vec<String> = Vec::new();
    for step in &ordered_steps {
        for a in &step.acceptance {
            let a = a.trim();
            if !a.is_empty() && !acceptance.iter().any(|x| x == a) {
                acceptance.push(a.to_string());
            }
        }
    }

    TaskPlan {
        order,
        steps: ordered_steps,
        acceptance,
        cycles,
        dangling,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str, deps: &[&str], acc: &[&str]) -> PlanTask {
        PlanTask {
            id: id.into(),
            title: id.into(),
            goal: format!("goal-{id}"),
            action: "create".into(),
            depends_on: deps.iter().map(|s| s.to_string()).collect(),
            acceptance: acc.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn empty_tasks_produce_empty_executable_plan() {
        let plan = build_task_plan(&[]);
        assert!(plan.order.is_empty());
        assert!(plan.is_executable());
    }

    #[test]
    fn topo_sort_respects_dependencies() {
        // build 依赖 prepare；deploy 依赖 build → 顺序必须 prepare, build, deploy
        let plan = build_task_plan(&[
            task("deploy", &["build"], &["部署成功"]),
            task("build", &["prepare"], &["编译通过"]),
            task("prepare", &[], &["需求确认"]),
        ]);
        assert_eq!(plan.order, vec!["prepare", "build", "deploy"]);
        assert!(plan.is_executable());
        assert_eq!(plan.acceptance, vec!["需求确认", "编译通过", "部署成功"]);
    }

    #[test]
    fn cycle_is_detected_and_not_in_order() {
        let plan = build_task_plan(&[
            task("a", &["b"], &[]),
            task("b", &["a"], &[]),
        ]);
        assert!(plan.order.is_empty());
        assert_eq!(plan.cycles, vec!["a", "b"]);
        assert!(!plan.is_executable());
    }

    #[test]
    fn dangling_dependency_is_reported_and_ignored() {
        let plan = build_task_plan(&[
            task("a", &["missing"], &[]),
        ]);
        assert_eq!(plan.order, vec!["a"]); // 悬空依赖被忽略，a 仍可执行
        assert_eq!(plan.dangling, vec!["missing"]);
        assert!(!plan.is_executable());
    }

    #[test]
    fn empty_id_gets_fallback_and_duplicates_dropped() {
        let plan = build_task_plan(&[
            task("", &[], &[]),
            task("real", &[], &[]),
            task("real", &[], &[]),
        ]);
        assert_eq!(plan.order, vec!["step-1", "real"]);
    }

    #[test]
    fn acceptance_deduplicated_in_order() {
        let plan = build_task_plan(&[
            task("a", &[], &["编译通过", "能启动"]),
            task("b", &["a"], &["编译通过", "有得分"]),
        ]);
        assert_eq!(plan.acceptance, vec!["编译通过", "能启动", "有得分"]);
    }
}
