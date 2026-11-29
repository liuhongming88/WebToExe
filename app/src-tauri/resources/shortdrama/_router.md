---
name: shortdrama_router
description: 短剧/漫剧制作总路由：先判断任务阶段（改编/剧本/分镜/提示词/剪辑），再按需加载最匹配的 short-drama-* 技能。用于小说改编短剧、写分集剧本、拆分镜、写图/视频提示词、审稿、剪辑。
---

# 短剧 / 漫剧技能路由（Short-Drama Router）

本技能包移植自 zenstory-ai/drama-skills（MIT，12 技能），覆盖短剧与漫剧从「小说拆解」到「剪辑成片」的完整链路。
价值是把分镜、提示词、审稿等专业方法写成版本锁定的文件，按需加载，而不是让模型凭记忆猜。

## 铁律

1. **先判阶段，再加载**：短剧任务先看用户要「改编 / 写剧本 / 拆分镜 / 写提示词 / 审稿 / 剪辑」哪一段，再读对应技能。
2. **只加载 1–3 个**：按「当前阶段 → 上下游衔接」的顺序，绝不一次塞进 5 个以上（会互相稀释、上下文爆炸）。
3. **加载方式**：输出元动作 `{"action":"load_tool","tool_id":"<id>"}`，或正文写 `[技能:<id>]`。id 取下方索引原样字符串。
4. **不生成媒体**：本包技能只产出剧本/分镜/提示词文本，真正的图/视频生成走平台 Seedance / 剪映 connector。

## 阶段索引（按创作链路顺序）

| 阶段 | 技能 id | 干什么 | 触发词 |
|---|---|---|---|
| 总入口 | `short-drama` | 全局配置、制作形态选型、跨环节路由 | 做短剧/漫剧、新建短剧项目 |
| 拆解原著 | `short-drama-novel-analyze` | 拆小说/网文，评估改编价值、提取爽点 | 拆解小说、改编这本网文 |
| 立项开发 | `short-drama-develop` | 改编方案、分集大纲、核心冲突 | 出改编方案、立项、分集大纲 |
| 写剧本 | `short-drama-write` | 写/改单集剧本 | 写剧本、改一集 |
| 审稿 | `short-drama-review` | 独立审查剧本/分镜/提示词/成片 | 审稿、检查剧本 |
| 视觉资产 | `short-drama-assets` | 拆角色/场景/道具设定、连戏锁 | 拆角色、场景道具设定 |
| 分镜 | `short-drama-storyboard` | 拆镜、镜头表、首尾帧提示词 | 拆分镜、镜头设计 |
| 图像提示词 | `short-drama-image-prompts` | 角色/场景/道具设定图提示词 | 写图像提示词、设定图提示词 |
| 视频提示词 | `short-drama-video-prompts` | 分镜→可复制的视频提示词 | 写视频提示词、Seedance 提示词 |
| 生成执行 | `short-drama-produce` | 调用已配置接口生成图/视频/配音 | 生成视频、出片 |
| 剪辑 | `short-drama-edit` | 剪成成片、字幕、响度、渲染 | 剪辑、加字幕、合成 |
| 对标拆解 | `short-drama-breakdown` | 拆对标成片，测镜长节奏 | 拆解对标、分析爆款 |

## 推荐组合（按典型任务）

- **小说改编短剧**：`short-drama-novel-analyze` → `short-drama-develop` → `short-drama-write`
- **原创剧本**：`short-drama-develop` → `short-drama-write` → `short-drama-review`
- **拆镜出提示词**：`short-drama-storyboard` → `short-drama-video-prompts`（→ `short-drama-image-prompts`）
- **成片**：`short-drama-produce` → `short-drama-edit`
