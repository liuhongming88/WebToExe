//! 反思与升级阶梯（L6 P0 · kernel/reflect）
//!
//! 把原来的「Guardian 熔断」改造成「升级阶梯」：
//!   同错 1 次 → 继续重试
//!   同错 2 次 → 换策略（附该类错误的专用提示）
//!   同错 3 次 → 升模型档
//!   同错 4 次 → 拆任务
//!   同错 5 次 → 带诊断上报用户（不再空转）
//!
//! 与旧 Guardian 的关系：复用同一套「归一化错误键」判定（`orchestrator::guardian_compile_key`），
//! 但不再返回 bool 熔断，而是返回结构化升级指令 + 一条反思记录。
//!
//! 本模块纯逻辑，不依赖 Tauri / 网络，可单测。
#![allow(dead_code)]

use crate::route::complexity::ModelTier;
use serde::{Deserialize, Serialize};

/// 失败分类：决定「换策略」时给什么提示
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorClass {
    /// 编译失败（g++ 报错）
    Compile,
    /// 补丁失败（SEARCH 片段找不到 / 不唯一）
    Patch,
    /// 协议失败（模型没输出合法 JSON）
    Protocol,
    /// 工具失败（路径不存在、权限、进程启动失败）
    Tool,
    /// 模型调用失败（超时、限流、空回复）
    Model,
    /// 执行超时
    Timeout,
}

/// 升级阶梯阈值（默认 2 / 3 / 4 / 5）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflectThresholds {
    pub strategy: u32,
    pub model: u32,
    pub split: u32,
    pub giveup: u32,
}

impl Default for ReflectThresholds {
    fn default() -> Self {
        Self {
            strategy: 2,
            model: 3,
            split: 4,
            giveup: 5,
        }
    }
}

impl ReflectThresholds {
    /// 阈值必须单调递增，否则阶梯会错乱（配置坏了就回落默认）
    pub fn normalized(self) -> Self {
        let mut t = self;
        if t.strategy == 0 {
            t.strategy = 2;
        }
        if t.model < t.strategy + 1 {
            t.model = t.strategy + 1;
        }
        if t.split < t.model + 1 {
            t.split = t.model + 1;
        }
        if t.giveup < t.split + 1 {
            t.giveup = t.split + 1;
        }
        t
    }
}

/// 升级指令：内核据此决定下一轮怎么调模型
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Escalation {
    /// 正常继续
    Continue,
    /// 换策略（附带要注入下一轮的提示）
    ChangeStrategy(String),
    /// 升模型档（是否真的能用强模型由 host 按付费授权决定）
    EscalateModel(ModelTier),
    /// 拆任务（附带拆分建议）
    SplitTask(String),
    /// 停止并上报用户（必须带诊断）
    GiveUp(String),
}

/// 单条反思记录：诊断 / 假设 / 下一步
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reflection {
    pub error_class: ErrorClass,
    pub diagnosis: String,
    pub hypothesis: String,
    pub next_step: String,
    pub streak: u32,
}

/// 反思器
#[derive(Debug, Clone)]
pub struct Reflector {
    thresholds: ReflectThresholds,
    last_key: Option<String>,
    streak: u32,
    reflections: Vec<Reflection>,
}

impl Reflector {
    pub fn new(thresholds: ReflectThresholds) -> Self {
        Self {
            thresholds: thresholds.normalized(),
            last_key: None,
            streak: 0,
            reflections: Vec::new(),
        }
    }

    pub fn thresholds(&self) -> ReflectThresholds {
        self.thresholds
    }

    pub fn streak(&self) -> u32 {
        self.streak
    }

    pub fn reflections(&self) -> &[Reflection] {
        &self.reflections
    }

    /// 记录一次失败，返回（升级指令，反思记录）。
    ///
    /// `key` 必须是归一化错误键（同一处错误跨轮次保持一致），否则阶梯永远升不上去。
    pub fn on_failure(
        &mut self,
        class: ErrorClass,
        key: &str,
        feedback: &str,
    ) -> (Escalation, Reflection) {
        if self.last_key.as_deref() == Some(key) {
            self.streak = self.streak.saturating_add(1);
        } else {
            self.last_key = Some(key.to_string());
            self.streak = 1;
        }

        let brief = truncate(feedback, 120);
        let esc = if self.streak >= self.thresholds.giveup {
            Escalation::GiveUp(format!(
                "连续 {} 次同一错误（{:?}），已尝试换策略/升模型/拆任务仍失败。最近反馈：{}",
                self.streak, class, brief
            ))
        } else if self.streak >= self.thresholds.split {
            Escalation::SplitTask(split_hint(class))
        } else if self.streak >= self.thresholds.model {
            Escalation::EscalateModel(ModelTier::Strong)
        } else if self.streak >= self.thresholds.strategy {
            Escalation::ChangeStrategy(strategy_hint(class))
        } else {
            Escalation::Continue
        };

        let reflection = Reflection {
            error_class: class,
            diagnosis: format!("第 {} 次遇到同类错误（{:?}）：{}", self.streak, class, brief),
            hypothesis: hypothesis(class).to_string(),
            next_step: next_step(&esc),
            streak: self.streak,
        };
        self.reflections.push(reflection.clone());
        (esc, reflection)
    }

    /// 成功（或换了新错误）后清零阶梯
    pub fn on_success(&mut self) {
        self.last_key = None;
        self.streak = 0;
    }
}

/// 换策略提示：每一类错误给「具体动作」，不给空话
fn strategy_hint(class: ErrorClass) -> String {
    match class {
        ErrorClass::Compile => {
            "不要再改同一处。先 read_file 读完整文件确认类型/头文件/命名空间，再整体重写出问题的那一个函数。"
        }
        ErrorClass::Patch => {
            "SEARCH 片段已失效或不唯一。改用 read_file 取最新内容后 write_file 整文件写入，不要继续猜片段。"
        }
        ErrorClass::Protocol => {
            "上一轮输出不是合法单 JSON。本轮只输出一个 JSON 对象，不要解释文字、不要代码块围栏。"
        }
        ErrorClass::Tool => {
            "同一工具连续失败，换工具或换路径；不要重复同一个参数。"
        }
        ErrorClass::Model => "上游调用异常，本轮缩短输出（只写一个函数），减少超时概率。",
        ErrorClass::Timeout => "本轮缩小范围：只改一个文件的一个函数，先拿到可编译的最小产物。",
    }
    .to_string()
}

/// 拆任务提示
fn split_hint(class: ErrorClass) -> String {
    let base = "把当前目标拆成可独立验证的小步：先只保证能编译通过的空实现，再逐个函数补全，每步单独编译验证。";
    match class {
        ErrorClass::Compile => format!("{base} 当前编译错误涉及多处，先修第一处，其它先注释或留桩。"),
        ErrorClass::Patch => format!("{base} 补丁类失败不要跨文件连环改，一次只改一个文件。"),
        ErrorClass::Protocol => format!("{base} 协议类失败说明输出太长，拆成「先出骨架，再逐个补洞」。"),
        ErrorClass::Tool => format!("{base} 工具类失败说明环境缺东西，先把环境补齐再说功能。"),
        ErrorClass::Model => format!("{base} 模型类失败说明单轮负担过重，拆成多次小请求。"),
        ErrorClass::Timeout => format!("{base} 超时说明单轮工作量过大，拆成多次小步。"),
    }
}

fn hypothesis(class: ErrorClass) -> &'static str {
    match class {
        ErrorClass::Compile => "多半是上下文不足（只看到局部代码）或改动点选错，不是模型完全不会。",
        ErrorClass::Patch => "多半是 SEARCH 片段基于过期内容生成，文件已被上一轮改过。",
        ErrorClass::Protocol => "多半是模型输出过长导致 JSON 被截断或夹带解释文字。",
        ErrorClass::Tool => "多半是路径/参数错误或环境缺依赖。",
        ErrorClass::Model => "多半是上游限流、超时或返回空。",
        ErrorClass::Timeout => "多半是单轮任务粒度过大。",
    }
}

fn next_step(esc: &Escalation) -> String {
    match esc {
        Escalation::Continue => "按上一轮反馈直接重试，不改策略。".to_string(),
        Escalation::ChangeStrategy(h) => format!("换策略：{h}"),
        Escalation::EscalateModel(t) => format!("升模型档到 {t:?} 重试（付费未授权时由 host 降为中档）。"),
        Escalation::SplitTask(h) => format!("拆任务：{h}"),
        Escalation::GiveUp(reason) => format!("停止并上报：{reason}"),
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ladder_progresses_on_same_error() {
        let mut r = Reflector::new(ReflectThresholds::default());
        let (e1, _) = r.on_failure(ErrorClass::Compile, "a.cpp:3:x", "error: x");
        assert_eq!(e1, Escalation::Continue);
        let (e2, _) = r.on_failure(ErrorClass::Compile, "a.cpp:3:x", "error: x");
        assert!(matches!(e2, Escalation::ChangeStrategy(_)));
        let (e3, _) = r.on_failure(ErrorClass::Compile, "a.cpp:3:x", "error: x");
        assert!(matches!(e3, Escalation::EscalateModel(_)));
        let (e4, _) = r.on_failure(ErrorClass::Compile, "a.cpp:3:x", "error: x");
        assert!(matches!(e4, Escalation::SplitTask(_)));
        let (e5, _) = r.on_failure(ErrorClass::Compile, "a.cpp:3:x", "error: x");
        assert!(matches!(e5, Escalation::GiveUp(_)));
        assert_eq!(r.streak(), 5);
        assert_eq!(r.reflections().len(), 5);
    }

    #[test]
    fn different_error_resets_ladder() {
        let mut r = Reflector::new(ReflectThresholds::default());
        r.on_failure(ErrorClass::Compile, "k1", "e");
        r.on_failure(ErrorClass::Compile, "k1", "e");
        let (e, _) = r.on_failure(ErrorClass::Compile, "k2", "e2");
        assert_eq!(e, Escalation::Continue);
        assert_eq!(r.streak(), 1);
    }

    #[test]
    fn success_resets_ladder() {
        let mut r = Reflector::new(ReflectThresholds::default());
        r.on_failure(ErrorClass::Compile, "k", "e");
        r.on_failure(ErrorClass::Compile, "k", "e");
        r.on_success();
        let (e, _) = r.on_failure(ErrorClass::Compile, "k", "e");
        assert_eq!(e, Escalation::Continue);
    }

    #[test]
    fn thresholds_are_normalized_monotonic() {
        let t = ReflectThresholds {
            strategy: 0,
            model: 1,
            split: 1,
            giveup: 1,
        }
        .normalized();
        assert_eq!(t.strategy, 2);
        assert!(t.model > t.strategy && t.split > t.model && t.giveup > t.split);
    }

    #[test]
    fn reflection_carries_diagnosis() {
        let mut r = Reflector::new(ReflectThresholds::default());
        let (_, refl) = r.on_failure(ErrorClass::Patch, "k", &"x".repeat(300));
        assert!(refl.diagnosis.contains("Patch"));
        assert!(refl.diagnosis.chars().count() < 200, "反馈必须截断");
        assert!(!refl.next_step.is_empty());
    }
}
