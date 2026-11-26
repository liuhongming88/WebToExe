# WebToExeLhm · 术语表（CONTEXT.md）

> 一词一条，供所有 Agent 拼 prompt 时按相关度注入，统一叫法、避免各叫各的。
> 格式：`术语 | 定义 | 别名/禁用叫法 | 代码落点`

接单台 | 多目标意图的入口：把用户原话切分为可独立派发的意图任务 | intake / 接单 / 意图切分 | stores/requirement.ts
派单 | 把接单台产出的任务按岗位分派给办公室经理 | dispatch / 分派 | stores/devmode.ts
办公室经理 | 多智能体编排的总协调者，按岗分派、汇总交棒 | 经理 / orchestrator | stores/orchestrator.ts
复现闸门 | 失败修复前硬判定：runtime/behavior 失败且复现信息不全时先落卡停下，编译错误放行 | 复现卡 / repro gate | stores/reproGatePure.ts
澄清闸门 | 置信度不足或关键槽位缺失时弹窗先问，不瞎猜 | Grill-Me / 澄清卡 | stores/requirement.ts shouldClarifyIntent
需求账本 | 澄清结果的落盘记录（.wte/intent-ledger.json），区分用户确认与平台假设 | IntentLedger / 账本 | utils/intentLedger.ts
意图契约 | 澄清后锁定的验收口径，执行与验收读同一份 | contract / 契约 | utils/intentContract.ts
交棒 | 任务完成时的结构化摘要（目标/证据/产物/下游输入），供下一环节接手 | handoff / 交接 | stores/devmode.ts
副脑 | 平台内嵌的本地模型（免费池），做意图理解与规则兜底 | brain / 免费池 | stores/requirement.ts analyzeIntent
免费池 | 本地 DSH 网关（127.0.0.1:8787）的免费模型通道 | dsh / 免费额度 | src-tauri gateway
开发者模式 | 高级用户模式，暴露完整工具与中间栏，可自主编排 | dev 模式 | stores/devmode.ts
儿童模式 | 面向低龄用户的简化模式，内容与交互收敛 | 儿童板块 | stores/kidmode.ts
ADR | 不可逆决策记录（.wte/adr/NNN-slug.md），只记 IPC 契约/数据口径/发版口径/权限模型 | 决策记录 | .wte/adr
技能权限位 | 技能触发方式：manual（仅人工点名）/auto（模型可自触发）/both | invocation | src-tauri skills.rs SkillMeta
复现卡 | 复现闸门落盘的四要素：命令/输入/期望/实际（+环境） | repro card | .wte/repro/<hash>.md
