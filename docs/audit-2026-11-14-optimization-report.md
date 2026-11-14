# WebToExe v7.0.1 项目核查 · 优化与修复报告

> 核查时间：2026-11-14 · 核查基线：main @ `067e6de`（仓库完美态七项，v7.0.1 满血包已上 Gitee release 1306014）
> 核查范围：代码健康度 / 功能优化 / 修复点 / 健壮性加固 / 遗留裁决 / 未来特性
> 状态：**待确认** —— 请逐项勾选，我按确认项实施

---

## 一、整体健康度结论

| 硬性检查 | 结果 | 说明 |
|---|---|---|
| 前端类型检查 `vue-tsc --noEmit` | ✅ 0 错误 | 全量 .ts/.vue 类型检查通过 |
| Rust 编译 `cargo check` | ✅ 编译通过 | 无错误，但有 **48 条告警** |
| 前端构建 `vite build` | ✅ 成功 6.60s | 仅 chunk>500KB 体积提示（非阻断） |
| 单元测试 `vitest` | ✅ 44 文件 / 473 用例全过 | 2.96s |

**结论：代码健康度良好，无编译/类型/测试阻断。** 主要技术债是 48 条 Rust 告警（100% 来自 `reports.rs` 死代码）与前端 bundle 体积告警。

---

## 二、修复点（建议优先处理）

### F1. reports.rs 死代码清理 —— 消除全部 48 条告警
- **问题**：`app/src-tauri/src/reports.rs` 存在大量未使用代码，`cargo check` 的 48 条 `dead_code` 告警**全部**源于此文件。
- **7 个公开未用函数**：`pending_take_all`(L496)、`pending_restore`(L504)、`pending_count`(L516)、`save_report_config`(L558)、`report_repo_path`(L572)、`put_report`(L587)、`flush_pending_reports`(L665)。
- **连带未用内部项**：`load_pending_in` / `save_pending_in` / `record_pending(_in)` / `pending_path(_in)` / `sent_path(_in)` / `sent_fingerprints(_in)` / `scrub` / `scrub_rules` / `rules` / `RULES` / `SCRUB` / `normalize` / `truncate_chars` / `truncate_bytes` / `validate_stage` / `validate_fix_kind` / 结构 `SentList` / `ScrubRules` / `Rules` / `Report` / `ReportDraft`。
- **注意**：`reports` **模块本身有引用**（`lib.rs:18 mod reports`、`lib.rs:266 download_apply_reports`），**不可整体删模块**，只清理未用符号。
- **收益**：`cargo build` 告警归零，构建日志干净。
- **风险**：低。纯删除未用代码，不涉及运行时逻辑。
- **工作量**：约 1 次小提交。

### F2. 仓库垃圾文件清理
- **问题**：工作区存在两个误命令产物（均未跟踪）：根目录 `--help`、`app/src-tauri/--win`。
- **建议**：从磁盘删除，保持工作区整洁。
- **风险**：无。

### F3. noCodePrompt 加固（可选，低成本）
- **问题**：`app/src/stores/agent.ts` L1060 `noCodePrompt(lang)` 未对 `lang` 做 `.trim()`；若上游传入带空白的语言串（如 `" html "`），会落入默认 `cpp` 分支，可能给 H5 任务下发错误的「只输出 ```cpp」指令，导致反复重试抓取。
- **建议**：入口加 `const l = (lang || "").trim().toLowerCase();`，调用点 `agent.ts` L4728 传干净值。
- **风险**：极低。当前语言分支（html/h5、python/py、默认 cpp）逻辑本身正确，仅补防御性清洗。

---

## 三、功能优化（低优先 / 按需）

### O1. 前端 bundle 体积优化
- **问题**：`vite build` 提示 3 个 chunk >500KB：`editor.api` 1.73MB、`iconRegistry` 1.01MB、`index` 833KB。
- **建议**：`build.rollupOptions.output.manualChunks` 拆分 vendor / monaco / 编辑器，或调 `chunkSizeWarningLimit`。
- **说明**：桌面 Tauri 本地加载，收益有限，**低优先级**；如做，需回归测试编辑器功能。

### O2. 编译参数组装第三档（架构 TODO）
- **现状**：`orchestrator.rs` L1622/L1636 已实现两档优先级（toolchain 插件 > TOML 配置），第三档「> 硬编码」标注 TODO。
- **建议**：确认是否仍需第三档兜底；如需则实现，否则更新注释去除 TODO 标记。
- **风险**：中（影响编译参数组装）。需实测各语言编译。

### O3. agentStore 多实例重构（长期）
- **现状**：`agent.ts` L1342 `TODO(V6.3.0)`：彻底重构 agentStore 支持多实例并发（按 tabId 隔离），届时移除主脑互斥锁（`taskStore.ts` L182 过渡保护）。
- **建议**：作为**未来特性**立项，本次发版不实施（改动面大，风险高）。
- **风险**：高（涉及核心调度）。

---

## 四、遗留裁决项（需你拍板，非代码问题）

### D1. LICENSE 协议
- **现状**：并行 agent 已把 LICENSE 从 **MIT** 改为 **AGPL-3.0**（提交在 3b44cc7 链上，已备份至 backup 分支）。
- **决策点**：**MIT**（宽松、利于传播与商用闭源集成）还是 **AGPL-3.0**（强传染、开源义务重）？
- **建议**：若主打开源社区传播+极客福利，**MIT** 更贴合「白嫖/免费」定位；AGPL 会限制闭源商用接入。

### D2. 并行 agent WIP 工作区改动（11 文件 +455/-6）
- **内容**：`run_console_probe` 控制台游戏探针（build.rs +161）、`web_ai_bridge.js` +207、`agent.ts` +37 等。
- **决策点**：这些是并行 agent 的**未完成特性**，不应混入本次 v7.0.1 发版。已备份至 `backup/parallel-agent-*`。
- **建议**：保持不动，留主脑协调后续分支；本次发版维持纯净。

### D3. 未跟踪设计文档去向
- **文件**：`docs/ekko-computer-use-os-skill-design.md`、`docs/ekko-image-gen-tool-design.md`、`docs/ekko-integration-plan-and-risk-report.md`（Ekko 集成设计 Task #46/47/48）、`docs/v8.0-capability-gap-self-completion.md`（能力缺口自主补全设计）。
- **决策点**：提交进树（作为 docs/ 设计文档）还是暂不入库。
- **建议**：作为未来特性设计稿**入库**（docs/），便于后续立项追踪。

---

## 五、未来特性提案（本次不实施，仅登记）

- **V8.0 能力缺口自主补全**：`TOOL_NOT_FOUND → capability_gap → GitHub 搜索 → 免费 LLM 评估 → 黄卡 → 安装 → 恢复执行`（`docs/v8.0-capability-gap-self-completion.md`）。
- **Ekko Studio 集成**：计算机使用 OS Skill（#46）、图片生成工具（#47）、集成计划与风险报告（#48）。
- **GitHub 首发**：README 门面润色、V2EX/掘金发布帖润色（你曾说「随时告诉我」）。
- **Rust 原生重写网关**：替代外挂免 Key 网关方案（个人背景关注项）。

---

## 六、建议执行顺序（确认后）

1. **F1** reports.rs 死代码清理（48 条告警归零）
2. **F2** 垃圾文件删除（`--help`、`app/src-tauri/--win`）
3. **D1** 确认 LICENSE 协议（MIT / AGPL）
4. **F3** noCodePrompt 加固
5. **O1**（可选）bundle 体积优化
6. **D2/D3** 并行 WIP 与设计文档处置（主脑协调）

> 确认方式：直接回复「确认 F1、F2、F3」或「全部确认」或「只做 F1」等，我按清单实施并回报。
