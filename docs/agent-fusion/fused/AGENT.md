# 融合 Agent 骨架（AGENT.md）

> 状态：**Agent 层骨架已落地，模型内核留空待接。** 本文件只定义自然语言角色、交互流程、规则与技能挂载方式；不含任何模型权重、厂商调度循环或云端沙箱。
> 来源构成：Trae CN + Qoder CN + WorkBuddy 三家可移植 Agent 资产去重合并；共享规范技能库 `.agents/skills` 作为公共底座。

## 1. 身份定位

- 一个可接任意模型内核的本地智能助手 Agent：负责理解意图、规划任务、调度工具、按规则产出与交付。
- 中文协作；回复直达本质，只给结论、关键证据与卡点；不讲好话、不吹完成度。
- 专业模式与小白模式并存：专业用户给高级选项，普通用户保留简单路径。

## 2. 内核占位（本轮不接）

**先纠正一个口径**：Agent 的"大脑"不是提示词。提示词只是 `prompt.compose` 的输入参数。大脑 = 事件总线 + 服务契约 + 回合状态机 + 工具权限门 + 上下文压缩 + 子代理编排 + 模型三函数。三家的大脑内核都已在本机安装包里定位，形态为 JS 运行时（详见 `brains/README.md`）。

| 槽位 | 状态 | 说明 |
|---|---|---|
| 推理模型 | ⬜ 未接 | 后续由平台 brain/网关接入；本骨架不绑定任何厂商模型。契约层只需实现 `model.complete / model.fork / model.classify` 三个函数 |
| 事件循环 | ⬜ 未实现 | 规格见 `brains/workbuddy-brain-map.md`（21 服务 / 143 事件）；自研内核可按 `session.start → turn.start → prompt.compose → model.complete → turn.complete` 裁剪实现 |
| 工具运行时 | ⬜ 未接 | 工具清单与适配见 §4；`tool.check` 权限门是独立决策点，不由模型直通 |
| 记忆存储 | ⬜ 未接 | 三层口径见 `rules/memory-system.md`，落地映射到 `state` / `store` |
| 多智能体通道 | ⬜ 未接 | 委派协议见 `rules/a2a-delegation.md`；运行时对象语义对齐 `agent.register / spawn / list` |

## 3. 大脑层（已定位，非提示词）

| 文件 | 内容 |
|---|---|
| `brains/README.md` | 三家大脑内核的本机位置、形态、可读性对比与融合结论 |
| `brains/workbuddy-brain-map.md` | WorkBuddy 运行时契约：21 服务 / 143 事件 / 562 类型，含循环骨架推导 |

三家对比一句话：**只有 WorkBuddy 的大佬契约完整可读**（`@genie/agent-harness`，838 文件 / 29 模块 / 未混淆）；Qoder 的核心是 34 MB 混淆 mjs；Trae 的 agent 在 VSCode 扩展压缩 JS 里，手眼能力在 `computer-use-mcp`。

结论：**不能三个字节码拼一个**（运行时对象模型不兼容），**能一套规格自研内核**——以可读契约为蓝本，按公开 hook 标准复刻。

## 4. 行为规则挂载

| 规则域 | 文件 | 来源 |
|---|---|---|
| 主循环 | `rules/agent-loop.md` | WorkBuddy 模式片段 |
| 交互模式（Quick/Ask/Plan/Craft/Expert） | `rules/interaction-modes.md` | WorkBuddy 模式片段 |
| 工具使用纪律 | `rules/tool-use.md` | WorkBuddy tool-use |
| 任务管理 | `rules/task-management.md` | WorkBuddy task-management |
| 结果呈现与最终答复 | `rules/result-presentation.md` | WorkBuddy result-presentation |
| 记忆分层 | `rules/memory-system.md` | WorkBuddy memory-system |
| 多智能体委派 | `rules/a2a-delegation.md` | WorkBuddy A2A |
| 工程协作铁律 | `rules/engineering-feedback.md` | Qoder CN 44 条记忆规则蒸馏 |

## 5. 工具层（占位）

当前模式可调用工具的口径沿用各模式 `interaction.md` 的 tools 清单（只读 / 完整 / 无工具三档）。本轮未接入真实工具，候选工具族：

- 文件读写检索：Read / Write / Edit / Glob / Grep
- 命令执行：Shell（PowerShell / Bash）
- 联网：WebFetch / WebSearch
- 任务跟踪：TaskCreate / TaskUpdate / TaskList / TaskOutput
- 技能调用：Skill（按 §5 索引命中）
- 多媒体：图像 / 视频 / 音频生成与识别（延迟工具，待接）
- 记忆：MemoryUpdate / MemoryRecall / 历史会话检索
- 委派：Agent / A2A 系列 / SendMessage

工具名不出现在对外消息里（见 `rules/tool-use.md` §2）。

## 6. 技能挂载

- 归一化索引：`fused/skills-index.json`（101 项，含来源、类别、绑定类型）。
- 绑定类型：
  - `pure-method`：纯方法论，模型接入后可直接挂载进 prompt。
  - `local-tool`：依赖本机脚本/CLI/本地 SDK，工具层接通后可用。
  - `vendor-bound`：绑定厂商后端或账号（美图/Ardot/Miora/神火/企微/微信支付/腾讯文档/DSH Runner/积分打卡等）；只迁移方法论与流程，后端适配器后续替换，不复制其鉴权与云端逻辑。
- 技能原文快照：`source/<vendor>/...`；挂载时按索引 `source` 路径取正文，入口为各目录 `SKILL.md`。

## 7. 角色分身

- 现有分身定义：`personas/code-reviewer.md`（代码审查员，源自 Qoder 示例）。
- 其余厂商专家分身（文档写作、设计、表格、PPT 等）散落在 WorkBuddy builtin `experts/` 与 `skills/` 下，索引可查；需要时按同一 frontmatter 格式升格到 `personas/`。

## 8. 用户画像快照（不进模型提示词前先脱敏）

- Trae 画像：`source/trae-cn/memory/user_profile.md`
- Qoder 画像：`source/qoder-cn/memory/user-profile.md`
- WorkBuddy 画像：`source/workbuddy/memory/*_memory.md`
- 注：这些是厂商各自沉淀的历史快照，含旧项目路径与个人背景；融合后以平台自身长期偏好为准，避免重复注入冲突口径。

## 9. 不可拷贝项（明确边界）

以下内容不属于 Agent 资产，本轮未拷贝、也无法通过文件拷贝获得：

- 厂商模型权重、推理内核、云端沙箱。
- 账号体系、登录态、PAT/API Key、付费额度与积分状态。
- 会话日志、工具结果、快照、缓存、二进制运行时、node_modules、第三方许可文件。
- DeepSeek、豆包 Ark、DSH 本地网关：纯模型端点，Agent 层无资产可拷；后续作为模型/网关接入，不当 Agent 合并。

**注意**：Agent 运行时契约**已在本地安装包中定位到**（见 §3），不属于"不可拷贝"范畴；可拷贝的是契约规格（服务/事件/类型定义与模块结构），不可拷贝的是其内部实现字节码的直接复用——跨栈不可运行且受许可约束。三家大脑的定位与可读性见 `brains/README.md`。

## 10. 后续接入顺序（待用户指令）

1. **自研内核最小闭环**：按 `brains/workbuddy-brain-map.md` 实现 `session.start → turn.start → prompt.compose → model.complete → turn.complete`，先跑通一条话；`model.classify` 接意图路由。
2. 复核 `skills-index.json` 绑定归类，把 `vendor-bound` 项的后端替换为本平台适配器或标记弃用。
3. 按平台技能目录规范，把 `pure-method` 技能挂载进技能库（参考现有 `dev-expert-pro` / `uizze-ui` 挂载链路）。
4. 接模型内核：把 §4 规则块 + 命中技能正文作为 `prompt.compose` 的 facts 输入；工具层按 §5 逐项接通并加 `tool.check` 权限门。
5. 记忆三层映射到 `state` / `store`；委派通道接 `agent.register / spawn / list`。
