# 14 V9.3 新系统专题

> 覆盖 V9.1–V9.3.1 相对 V9.0 的主要增量：自动任务调度、多智能体办公室与圆桌、Office/PDF/海报工具箱、exe 插件、模型统计、技能大脑与发布链路。
> 代码基线 `9.3.1`；统计口径来自 `app/src/data/qa-stats.json`（2026-12-15）。

## 1. 自动任务调度（`agent_schedule`）

**职责**：让「定时 / 周期 / 手动触发」的无人值守任务落地：持久化任务表、调度循环、Webhook 入口、执行历史与备注。

**后端**：`app/src-tauri/src/agent_schedule.rs`

| 项 | 说明 |
|---|---|
| `ScheduleTask` | 任务定义：名称、触发规则（cron/间隔/一次性）、prompt、绑定的项目/模式、启用状态等 |
| `ScheduleStore` | 持久化容器（加载/保存由 `schedule_state` / `schedule_save_task` 负责） |
| `ScheduleHistoryEntry` | 单次执行记录（成功/失败、摘要、时间）；`HISTORY_LIMIT = 50` 条/任务 |
| `WEBHOOK_PORT = 8797`（~8801 顺延） | 本地 Webhook 入口，`start_webhook()` 启动 |
| `start_scheduler()` | 常驻调度循环，按触发规则派发任务 |
| `schedule_trigger(id)` | 手动立即触发；`schedule_note(id, ok, summary)` 写执行结果 |
| `schedule_history(id, n)` | 读取最近 n 条历史 |
| `schedule_set_global(enabled)` | 全局总开关 |

**前端**：`app/src/stores/agentSchedule.ts` + `api/modules/schedule.ts` + 自动任务面板。支持任务 CRUD、启停/暂停、立即执行、历史与备注、全局开关。

**关键设计**：
- 调度器随网关/应用启动常驻，**首次触发不阻塞启动**；
- 所有触发执行都写历史与备注，失败不会静默；
- 工具侧 `schedule_task` 可供 Agent 登记任务，实现「对话里定规则 → 到点无人值守执行」。

**排障**：任务不触发先查全局开关与单任务启用状态，再查持久化文件；Webhook 占用 8797~8801（8787~8791 归网关、8792~8796 归视频接口/OpenMotion），全部被占时 Webhook 入口放弃启动，但不影响定时调度。

## 2. 多智能体办公室（`experts` + `orchestrator` + `office`）

**目标**：把「一个模型串行做完所有事」升级为「意图探员 → 主脑约束 → 办公室总经理分派 → 员工执行 → 阶段验收交棒 → 实时看板」。

**组织口径**：15 个 AI 员工、16 位领域专家、3 个专家团队、5 层组织架构。

**后端**：
- `experts.rs`：`Expert { slug, name, ... }`、`Team { id, members }`、`ExpertCatalog`；`get_expert(slug)`、`all_experts()`、`all_teams()`、`expert_catalog()`、`list_experts()`。
- `orchestrator.rs`：复合需求拆成带 `owner / inputs / outputs / 验收标准 / 依赖` 的 `TaskStep` 工作流；并行任务在 `orchestrator.ts` 做 fail-closed 阻断。
- `brain.rs`：模型调用与执行；生产主循环为 brain 异步循环 + `kernel::Driver`，旧 `LoopKernel` / `run_loop` / `brain_build` 已删除。
- `kernel/*`：`TaskBudget`（轮次/墙钟/Token/金额）、`TaskLedger`（JSONL 账本）、`Reflector`（反思阶梯）。

**前端**：`components/hub/*` 办公室看板，`stores/office*.ts` / `employee*.ts` 维护任务、员工状态（queued/running/blocked/done/failed）与活动流。

**硬规则**：
1. 用户 `@员工` 点名 = 直连通道，跳过自动选人；未经授权不得静默改派。
2. 未满足执行条件（缺工具/环境/权限/上游产物）先进入准备或 `blocked`，禁止盲目生成代码。
3. 目标不明确先澄清；出现硬阻塞、重复无进展或预算异常时主脑暂停并汇报缺口。
4. 并行任务必须隔离项目根、任务上下文、产物路径、预算与执行状态。

## 3. 圆桌专家（`roundtable`）

**后端**：`app/src-tauri/src/roundtable.rs`
- `RoundRole` / `RoundSpeech` / `RoundtableReport`；
- `convene_roundtable(code, error, requirement)`：围绕代码/报错/需求召集多专家发言并汇总；
- `convene_first_generation(code, requirement)` / `roundtable_first_generation(...)`：首轮生成场景的圆桌。

**前端**：圆桌日志已合并进专家分页（旧独立 Tab 路由自动跳转兼容）；板块统一可折叠，默认收起非核心区域。

## 4. 文档 / PDF / 海报工具箱

| 模块 | 关键函数 | 能力 |
|---|---|---|
| `office_kit.rs` | `write_docx` / `office_write_docx`、`write_xlsx` / `office_write_xlsx`、`write_pptx` / `office_write_pptx`、`read_xlsx` / `office_read_xlsx`、`read_pptx` / `office_read_pptx` | docx 段落、xlsx 表格、pptx 幻灯片读写（`DocxRequest` / `XlsxRequest` / `PptxRequest` / `PptxSlide`） |
| `pdf_kit.rs` | `read_pdf`、`pdf_read_text` | PDF 文本抽取 |
| `poster_kit.rs` | `poster_export_pdf(html, pdf)`、`export_html_to_pdf` | HTML 海报导出 PDF（异步） |

工具侧对应 `office_read` / `office_write` / `pdf_extract_text` / `poster_export_pdf`，Agent 可在对话中直接调用。

## 5. exe 插件接入

**后端**：`commands/exe_plugin.rs` + `exe_analysis.rs`
- `exe_plugin_import(raw_path)`：拖入 exe/快捷方式 → 解析真实路径与元信息 → 注册插件；
- `exe_plugin_list()` / `exe_plugin_delete(id)`：列表与删除；
- **安全**：LOLBins 黑名单命中时导入即拒；插件安装/运行需契约登记、权限声明与沙箱隔离，并保留签名校验入口。

**前端**：拖拽事件与现有打开文件逻辑统一；exe 插件面板由 `api/modules/exePlugin.ts` 封装调用。

## 6. 模型统计与成本账本

- `model_stats.rs`：`ModelStat` / `ModelStats` / `RankEntry`；`load_stats()`、`record(model, event, latency_ms)`、`record_reset()`、`rank(allowed)` 按调用次数/耗时/Token/金额排序。
- `kernel::TaskLedger` 写任务级 JSONL 账本；`kernel_ledger_summary` 返回近 24h 任务数、成功数、轮次、Token、金额。
- 账本与 L6 开关解耦：即使 `budget.json` 默认 `enabled=false` 也照常记账（标记「仅记账」）。

## 7. 技能大脑与三套技能包

- `skills.rs` + `skills/builtin_docs.rs`：内置 **54** 技能、`BUILTIN_SKILL_VERSION = 23`。
- `skill_brain.rs`：`SUB_REPOS = ["gamedev", "eng", "shortdrama"]`；`skill_brain_catalog(repos)` 列出子仓技能元数据（`SubSkillMeta`）。
- `gamedev_skills.rs`：游戏开发 80 技能包（岗位说明书 + 工作流按需读取，不整体加载）。
- `eng_skills.rs` / `dev_expert_skills.rs`：工程与开发专家技能。
- 原则：重复能力不重复接入；主脑 tier 锁 `on-demand`；技能正文按需读取。

## 8. 发布、报告与令牌

- `publish.rs`：`PublishConfig`、`load/save`、`publish_release(...)`；Gitee Release 附件上传的 `access_token` 放 URL 查询参数；注意按小时限流 403。
- `gitee_tokens.rs`：Gitee 令牌存取；私有令牌需具备仓库授权范围。
- `reports.rs`：问题/自进化上报与下行应用。

## 9. 与旧系统的关系（依赖图）

```
agentSchedule.ts ──IPC──> agent_schedule.rs ──trigger──> orchestrator / devmode 链路
office*.ts ──IPC──> experts.rs / orchestrator.rs / brain.rs
roundtable*.ts ──IPC──> roundtable.rs ──> brain.rs（多角色并发调用）
officeKit/pdfKit/posterKit ──IPC──> office_kit.rs / pdf_kit.rs / poster_kit.rs
exePlugin*.ts ──IPC──> commands/exe_plugin.rs ──> exe_analysis.rs + security gate
model_stats / TaskLedger ──汇总──> 设置页统计卡片 + L6 面板
skill_brain / gamedev_skills ──挂载──> skillAgent.ts / skills.ts
```

## 10. 验证清单（改动这些系统时）

1. `npx vue-tsc --noEmit` 0 错误；
2. `npm test` 全绿（285 spec / 3175 it，qa-stats 口径）；
3. `cargo test --all-targets -j 1` 全绿（1399 个，`-j 1` 不可省）；
4. `npm run qa:stats` 后同步 `docs/FEATURE_SUMMARY.md`、`docs/dashboard.html`、本 Wiki 数字；
5. 涉及发版时只走 `app/scripts/build-release.ps1`（强制签名、清旧 `.sig`、构建后验签）。
