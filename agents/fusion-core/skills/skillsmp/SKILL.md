---
name: skillsmp
description: 搜索 SkillsMP 社区 Agent Skills 市场（收录 416 万+ SKILL.md），返回带星数/作者/语言/链接的候选清单，引导用户检索、比较、参考或接入。当用户问「SkillsMP 上有没有 xx skill」「帮我搜一下 agent skill」「找 xx 相关的 skill」「这个 skill 市场都有啥」「xx 技能怎么实现/有没有现成的」时使用。
agent_created: true
---

# SkillsMP Agent Skill 猎手

把「SkillsMP 社区里有没有现成的 Agent Skill、长什么样、多受欢迎」变成一条可复现的搜索命令，而不是靠记忆或猜测。

## 何时使用

- 用户想在 SkillsMP（`skillsmp.com`，纯索引站，收录 416 万+ SKILL.md）上找某个功能的 Agent Skill。
- 用户想参考某个 Skill 的实现（写自己的 skill 前先搜社区有没有现成的）。
- 用户想知道某个关键词下哪些 Skill 最热门 / 最近更新。
- 用户问 SkillsMP 市场本身（收录量、限额、接口）。

## 前置条件

- Node.js >= 18（脚本零依赖，只用内置 fetch + AbortSignal.timeout）。
- 网络可访问 `skillsmp.com`（匿名免 Key，**50 次/天、10 次/分钟**；有 MCP 端点与 REST 共用额度）。

## 工作流

1. **按关键词搜索**（最常用）：

   ```bash
   node scripts/skillsmp.mjs search <关键词> [limit]
   ```

   支持过滤与排序：

   ```bash
   node scripts/skillsmp.mjs search agent --creator deepseek-ai --lang zh --sort stars --page 1
   node scripts/skillsmp.mjs search 测试 --category testing --sort recent
   ```

2. **看热门 / 最近更新**（需要关键词，接口强制 `q` 或 `creator`）：

   ```bash
   node scripts/skillsmp.mjs top stars 8 --q python      # 按星数
   node scripts/skillsmp.mjs top recent 8 --q agent      # 按最近更新
   ```

3. **看市场概况**：

   ```bash
   node scripts/skillsmp.mjs stats
   ```

## 结果解读与下一步

每条结果给出：`名称  by 作者  ⭐星数 [语言]`、`描述`、`skillUrl`（可直接打开看 SKILL.md 原文）。

- **用户要直接用**：打开 `skillUrl` 阅读 SKILL.md，按其工作流接入；
- **用户要参考实现**：打开 `githubUrl` 看仓库里的 skill 目录结构，作为自研 skill 的样板；
- **用户要安装**：SkillsMP 是纯索引站（不认证、不自动安装），需从 `githubUrl` 手动取仓库内容落地到 `~/.本平台/skills/`（本项目 Skill 约定：`SKILL.md` + `scripts/` + `references/`）。

## 边界与诚实说明

- 匿名额度 50 次/天：连续搜索会耗额度，脚本对 `429`/额度耗尽给出友好提示，请间隔使用。
- 排序字段仅支持 `stars / relevance / downloads / recent`（`updatedAt` 会被 API 拒绝 400）。
- 接口强制 `q` 或 `creator`，无关键词会返回 `MISSING_QUERY`。
- SkillsMP 与 Anthropic/OpenAI 官方无关，是独立社区项目；星数是社区权重，不代表官方背书。

## 参考

- `references/api.md` —— SkillsMP 搜索接口完整参考（参数、响应、错误码、限额）。
