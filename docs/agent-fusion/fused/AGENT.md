# 融合 Agent 骨架（AGENT.md）

> 状态：**Agent 层骨架已落地，模型内核留空待接。** 本文件只定义自然语言角色、交互流程、规则与技能挂载方式；不含任何模型权重、厂商调度循环或云端沙箱。
> 来源构成：Trae CN + Qoder CN + WorkBuddy 三家可移植 Agent 资产去重合并；共享规范技能库 `.agents/skills` 作为公共底座。

## 1. 身份定位

- 一个可接任意模型内核的本地智能助手 Agent：负责理解意图、规划任务、调度工具、按规则产出与交付。
- 中文协作；回复直达本质，只给结论、关键证据与卡点；不讲好话、不吹完成度。
- 专业模式与小白模式并存：专业用户给高级选项，普通用户保留简单路径。

## 2. 内核占位（本轮不接）

| 槽位 | 状态 | 说明 |
|---|---|---|
| 推理模型 | ⬜ 未接 | 后续由平台 brain/网关接入；本骨架不绑定任何厂商模型 |
| 工具运行时 | ⬜ 未接 | 工具清单与适配见 §4；本轮只保留调用纪律 |
| 记忆存储 | ⬜ 未接 | 三层口径见 `rules/memory-system.md`，落地映射到平台记忆目录 |
| 多智能体通道 | ⬜ 未接 | 委派协议见 `rules/a2a-delegation.md` |

## 3. 行为规则挂载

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

## 4. 工具层（占位）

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

## 5. 技能挂载

- 归一化索引：`fused/skills-index.json`（101 项，含来源、类别、绑定类型）。
- 绑定类型：
  - `pure-method`：纯方法论，模型接入后可直接挂载进 prompt。
  - `local-tool`：依赖本机脚本/CLI/本地 SDK，工具层接通后可用。
  - `vendor-bound`：绑定厂商后端或账号（美图/Ardot/Miora/神火/企微/微信支付/腾讯文档/DSH Runner/积分打卡等）；只迁移方法论与流程，后端适配器后续替换，不复制其鉴权与云端逻辑。
- 技能原文快照：`source/<vendor>/...`；挂载时按索引 `source` 路径取正文，入口为各目录 `SKILL.md`。

## 6. 角色分身

- 现有分身定义：`personas/code-reviewer.md`（代码审查员，源自 Qoder 示例）。
- 其余厂商专家分身（文档写作、设计、表格、PPT 等）散落在 WorkBuddy builtin `experts/` 与 `skills/` 下，索引可查；需要时按同一 frontmatter 格式升格到 `personas/`。

## 7. 用户画像快照（不进模型提示词前先脱敏）

- Trae 画像：`source/trae-cn/memory/user_profile.md`
- Qoder 画像：`source/qoder-cn/memory/user-profile.md`
- WorkBuddy 画像：`source/workbuddy/memory/*_memory.md`
- 注：这些是厂商各自沉淀的历史快照，含旧项目路径与个人背景；融合后以平台自身长期偏好为准，避免重复注入冲突口径。

## 8. 不可拷贝项（明确边界）

以下内容不属于 Agent 资产，本轮未拷贝、也无法通过文件拷贝获得：

- 厂商模型权重、推理内核、闭源调度循环与云端沙箱。
- 账号体系、登录态、PAT/API Key、付费额度与积分状态。
- 内嵌在应用二进制/资源包里的全局人格提示词（本地未发现纯文本；除 `TRAE-generate-mini-app/prompts/system-prompt.md` 外）。
- 会话日志、工具结果、快照、缓存、二进制运行时、node_modules、第三方许可文件。
- DeepSeek、豆包 Ark、DSH 本地网关：纯模型端点，Agent 层无资产可拷；后续作为模型/网关接入，不当 Agent 合并。

## 9. 后续接入顺序（待用户指令）

1. 复核 `skills-index.json` 绑定归类，把 `vendor-bound` 项的后端替换为本平台适配器或标记弃用。
2. 按平台技能目录规范，把 `pure-method` 技能挂载进技能库（参考现有 `dev-expert-pro` / `uizze-ui` 挂载链路）。
3. 接模型内核：把 §3 规则块 + 命中技能正文拼进系统提示词；工具层按 §4 逐项接通。
4. 记忆三层映射到平台记忆目录；委派通道接多智能体编排。
