# 14 V9.3 新系统专题

> 覆盖 V9.1–V9.3.1 相对 V9.0 的主要增量：自动任务调度、多智能体办公室与圆桌、Office/PDF/海报工具箱、exe 插件、模型统计、技能大脑与发布链路。
> 代码基线 `9.3.1`；统计口径来自 `app/src/data/qa-stats.json`（2026-12-16）。

## 1. 自动任务调度（`agent_schedule`）

**职责**：让「定时 / 周期 / 手动触发」的无人值守任务落地：持久化任务表、调度循环、Webhook 入口、执行历史与备注。

**后端**：`app/src-tauri/src/agent_schedule.rs`

| 项 | 说明 |
|---|---|
| `ScheduleTask` | 任务定义：名称、触发规则（cron/间隔/一次性）、prompt、绑定的项目/模式、启用状态等 |
| `ScheduleStore` | 持久化容器（加载/保存由 `schedule_state` / `schedule_save_task` 负责） |
| `ScheduleHistoryEntry` | 单次执行记录（成功/失败、摘要、时间）；`HISTORY_LIMIT = 50` 条/任务 |
| `WEBHOOK_PORT = 8797`（~8801 顺延） | 本地 Webhook 入口，`start_webhook()` 启动 |
| `start_scheduler()` | 常驻调度循环（`TICK_SECS = 10`），按触发规则派发任务 |
| `schedule_trigger(id)` | 手动立即触发；`schedule_note(id, ok, summary, runId?, status?)` 写执行结果 |
| `schedule_history(id, n)` | 读取最近 n 条历史（每任务只保留**最新** 50 条） |
| `schedule_set_global(enabled)` / `schedule_set_enabled(id, enabled)` | 全局总开关 / 单任务启停（启停不整对象保存，避免覆盖运行统计） |
| `validate_schedule(s)` | **后端唯一权威校验**：`every/daily/weekly/cron` 全形态 + 范围校验，保存与触发共用 |
| `missed_in_gap(schedule, gap_start, gap_end, offset)` | 纯函数：某调度规则在离线窗口内是否「本该触发过」（every / daily / weekly / cron 全覆盖） |
| `start_scheduler()` 内的 `catch_up()` | 启动时读 heartbeat，若离线 ≥ 30s（`TICK_SECS * 3`）则对每个「本该触发过」的任务补跑一次 |
| `deliver_fire()` + `agent_schedule_pending.json` | 每次触发**先落待执行队列再 emit**；`schedule_pending_take` 供前端启动兜底拉取，`schedule_note` 带 `runId` 确认移除（at-least-once） |
| `schedule_frontend_ready()` | 前端监听就绪握手：补跑最多等 30s，避免启动瞬间事件打空 |
| `schedule_autostart_get` / `schedule_autostart_set(enabled)` | 系统级守护：读写 `HKCU\...\CurrentVersion\Run` 的 `WebToExeLhmAutostart`（值 = `"<exe>" --autostart`），返回 `AutostartState { supported, enabled, command, exePath, stale }`；写后读回校验，删除后验证 |

**前端**：`app/src/stores/schedule.ts` + `api/modules/schedule.ts` + `components/settings/SchedulePanel.vue`。支持任务 CRUD、启停/暂停、立即执行、历史与备注、全局开关、开机自启开关、补跑计数展示。

**关键设计**：
- 调度器随网关/应用启动常驻，**首次触发不阻塞启动**；
- 所有触发执行都写历史与备注，失败不会静默；
- 工具侧 `schedule_task` 可供 Agent 登记任务，实现「对话里定规则 → 到点无人值守执行」。
- **系统级守护（P0）**：不写计划任务/服务（`schtasks` 在平台黑名单），只用当前用户 `Run` 键登记自启——无需管理员、一条命令可撤销、只影响本人。开关必须过 `security.request` 确认（服务持久化是安全红线），撤销不需要确认。语义是「**用户登录后在托盘静默启动**」（命令行带 `--autostart`，`AUTOSTART_SILENT` 拦掉 page-load / setup 兜底 / 首帧回执三条自动 reveal，托盘左键与菜单走 `reveal_main_window_by_user` 仍可唤出；托盘未建起来则不静默，避免隐身进程），不是登录前常驻服务；`stale` 表示登记路径与当前 exe 不一致（程序被移动过）；卸载由 `installer-hooks.nsh` 的 `PREUNINSTALL` 连带清理该值。
- **补跑（P0）**：`agent_schedule_heartbeat.json` 每 ≥60s 落一次 `lastSeenAt`（正常退出时也会写一次）；重启后若间隙 ≥30s，则计算 `[max(last_run_at, lastSeenAt), now]` 窗口，命中规则的每个任务**只补跑一次**（不补齐所有遗漏次数，避免开机瞬间雪崩），并累加 `missedCount` 作为诚实计数；前端标注「距上次调度心跳约 N 分钟，补跑一次」，不伪装成准点触发。从未跑过的任务（`lastRunAt == 0`）走正常到期逻辑，不参与补跑。超长离线窗口（>400 天 / >366 天）直接判「错过」，不因扫描上限漏判。
- **可靠性闭环（P0 加固）**：
  1. `deliver_fire` 先入 `agent_schedule_pending.json` 再 emit，前端 `initListeners` 里做 ready 握手 + `schedule_pending_take` 兜底，按 `runId` 去重 → 事件丢失不再等于「没执行却记成执行过」；
  2. 前端 `fireQueue` **串行**消费：总控忙时退避重试（5s × 12），不把「忙」写成失败、不丢任务；
  3. 触发状态**落盘失败就不派发**（否则重启按旧 `lastRunAt` 再跑一次 = 重复执行）；`save_store/history/pending` 全部走 `write_atomic`（临时文件 + rename），损坏的原档备份成 `agent_schedule.corrupt.json`；
  4. `schedule_save_task` **只覆盖配置字段**，`lastRunAt/runCount/missedCount/lastStatus` 由调度器与回执维护；启停走 `schedule_set_enabled`；
  5. 调度器用命名互斥量 `Local\WebToExeLhmScheduler` 做**单实例**闸门：第二实例只开窗口，不再跑第二个调度循环；
  6. prompt 任务的「已派发」写 `dispatched`（≠ 成功），tool 任务只有 `executeTool` 真实返回才算 `ok`。
- **无人值守安全边界**：定时工具任务**只放行 `low`（只读）工具**，中/高危一律 fail-closed——因为无人值守没人能点黄卡，而 `checkPermissionGate` 在默认 `auto` 权限下会给高危工具开绿灯；tool 入参必须是合法 JSON **对象**，非法则拒绝执行，绝不静默降级成 `{}`。

**排障**：任务不触发先查全局开关与单任务启用状态，再查持久化文件；重启后没补跑先查 heartbeat 文件是否被清理（首次安装/清空数据时无 heartbeat，视为首次启动不补跑）；自启不生效先查注册表值是否被安全软件清除。Webhook 占用 8797~8801（8787~8791 归网关、8792~8796 归视频接口/OpenMotion），全部被占时 Webhook 入口放弃启动，但不影响定时调度。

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

- `skills.rs` + `skills/builtin_docs.rs`：内置 **54** 技能、`BUILTIN_SKILL_VERSION = 23`（`kid_game_ui` 走单文件版本化，改正文不抬全局版本）。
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
schedule.ts ──IPC──> agent_schedule.rs ──trigger──> orchestrator / devmode 链路
  └─ 系统级守护：schedule_autostart_* → HKCU\...\Run（WebToExeLhmAutostart）
  └─ 补跑：heartbeat 文件 + missed_in_gap() → catch_up() → fire 事件带 missed/gapSecs
office*.ts ──IPC──> experts.rs / orchestrator.rs / brain.rs
roundtable*.ts ──IPC──> roundtable.rs ──> brain.rs（多角色并发调用）
officeKit/pdfKit/posterKit ──IPC──> office_kit.rs / pdf_kit.rs / poster_kit.rs
exePlugin*.ts ──IPC──> commands/exe_plugin.rs ──> exe_analysis.rs + security gate
model_stats / TaskLedger ──汇总──> 设置页统计卡片 + L6 面板
skill_brain / gamedev_skills ──挂载──> skillAgent.ts / skills.ts
```

## 10. 验证清单（改动这些系统时）

1. `npx vue-tsc --noEmit` 0 错误；
2. `npm test` 全绿（286 spec / 3190 it，qa-stats 口径）；
3. `cargo test --all-targets -j 1` 全绿（1417 个，`-j 1` 不可省）；
4. `npm run qa:stats` 后同步 `docs/FEATURE_SUMMARY.md`、`docs/dashboard.html`、本 Wiki 数字；
5. 涉及发版时只走 `app/scripts/build-release.ps1`（强制签名、清旧 `.sig`、构建后验签）。
