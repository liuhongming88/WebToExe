# WebToExeLhm Code Wiki

> 面向开发者的代码地图：项目整体架构、主要模块职责、关键类与函数、依赖关系、运行方式、已知问题。
>
> 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
> 代码基线：`9.3.2`（V9.3.x：多智能体办公室 / 圆桌专家 / 自动任务 / exe 插件接入均已落地）
>
> 文档核对时间：2026-12-17。核对方式：直接阅读源码 + `app/src/data/qa-stats.json`（`npm run qa:stats` 生成）。
> **数字口径唯一权威 = `app/src/data/qa-stats.json`**（2026-12-17 21:40 重跑）：Rust 测试 **1419**（其中 `#[ignore]` 42）/ 前端 **3194** 条、**286** 个 spec / IPC 注册 **444** / 工具 **64** / 内置技能 **54**（v23）+ gamedev **80** / 网关路由 **11** / MCP 预设 **5** / Agent **15** / 专家 **16** / 专家团队 **3** / Rust 源文件 **176** / 前端 store **129** · 组件 **98** · api 模块 **28** / 代码行 **249,618**。
> 本页及分章文档不再复制硬编码数字以外的统计；如需最新值，跑 `npm run qa:stats` 后只改本段。
> 自 2026-12-17 起 `frontendTests` 与 `npm run test` 实跑数已对齐（同为 3194）；若再次分叉，以实跑为准并回查 `gen-qa-stats.mjs` 的 `vitest list` 口径。

## 文档索引

| 章节 | 内容 | 适用场景 |
|---|---|---|
| [Code-Wiki-V9.3.2（单文件总览）](Code-Wiki-V9.3.2.md) | 一页看全：架构 / 模块职责 / 关键类与函数 / 依赖 / 运行方式 / IPC 与端口 | 第一次接触仓库、交接、评审 |
| [ROADMAP（能力台账）](../ROADMAP.md) | verified / wired / partial / design / parked 五态台账 + 已知风险 | 判断「这项到底做没做」 |
| [优化方案与进化方向](优化方案与进化方向-V9.3.2.md) | 问题分级（P0/P1/P2）+ 中长期方向 | 排期、技术决策 |
| [01 整体架构](01-architecture.md) | 分层、进程模型、三种工作模式、启动流程、目录结构、依赖图 | 第一次接触仓库 |
| [02 前端设计](02-frontend.md) | 启动链路、Pinia stores 分组、组件布局、IPC 封装、关键流程 | 改 UI / 改状态机 |
| [03 后端设计](03-backend.md) | 444 个 IPC handler、模块职责、构建流水线、错误与事件、数据目录 | 改 Rust / 加命令 |
| [04 多智能体与工具循环](04-agent-tool-loop.md) | 总控、意图识别、toolRegistry、toolLoop、自愈与验收门禁 | 改 Agent / 修工具调用 |
| [05 插件、技能、网关与更新](05-plugins-gateway-update.md) | 内嵌网关、多源调度、插件运行时、技能库、福利雷达、发版签名 | 做生态 / 发版 |
| [06 运行、构建与排障](06-build-run-troubleshooting.md) | 依赖、命令、环境变量、数据目录、FAQ | 本地跑起来 / 出包 |
| [07 V8.5 审计报告（历史）](07-v85-audit.md) | V8.5 版本一致性、改动、Bug/优化清单 | 追溯历史问题 |
| [08 互联网采集能力](08-web-acquisition.md) | 开源采集项目分析、统一 `web_acquire` 路由、安装与合规 | 做数据采集 |
| [09 书籍转技能](09-book-to-skill.md) | book-to-skill 方法论、`book_extract` 与知识通道 | 做知识库 |
| [10 Windows 效率工具箱](10-windows-toolbox.md) | Everything/Upscayl/Tailscale 命令接入 | 找文件 / 放大 / 组网 |
| [11 免费算力巡航引擎](11-free-compute-cruise-engine.md) | V9.0 四大机制：全网雷达、自动领取、402/429 冷却、极客控制台 | 改网关调度 / 排查 402 |
| [12 L6 意图理解评估与 V9.0 差距](12-l6-intent-v9-gap.md) | 意图理解真实能力栈、L1–L6 达标判定、P0/P1/P2 清单 | 评智能度 / 验收 |
| [13 自然语言理解升级方案](13-natural-language-understanding.md) | 意图 IR、槽位补全、多意图拆解、语义层接线 | 改意图链路 |
| [14 V9.3 新系统专题](14-v93-systems.md) | 自动任务调度、多智能体办公室/圆桌、Office/PDF/海报工具箱、exe 插件、模型统计与发布 | 读 V9.1–V9.3.1 增量 |

## 一分钟读懂仓库

```
用户需求（三种模式）
  ├─ 开发者模式：DevTerminal → orchestrator.dispatch → devmode.generateWithTools
  │                → runModelToolLoop → toolRegistry（write_file / compile / finish … 64 个工具）
  ├─ 专业模式：内嵌网页 AI（RPA 桥接）→ 抓码 → 落盘 → 本地编译 → 失败回灌修复
  └─ 儿童模式：极简 UI → 同一条构建流水线
        ↓
  Rust 后端（Tauri IPC 444 个 command）
  ├─ 构建器：cpp17 / python / web_exe / html_apk（app/src-tauri/src/builder/）
  ├─ 多智能体：orchestrator / brain / kernel::Driver / experts / roundtable / office
  ├─ 内嵌网关：gateway（127.0.0.1:8787，OpenAI 兼容 + WS + 手机遥控 + 免费池巡航）
  └─ 扩展：skills（54）/ plugins / evolve / office_kit / pdf_kit / poster_kit / agent_schedule
        ↓
  产物：dist/<产物>.exe 或 app.apk + 构建日志 / 运行探针 / 签名更新
```

## 关键入口速查

| 关注点 | 入口文件 |
|---|---|
| 前端根组件 | `app/src/App.vue` |
| 路由（工作台 / 设置 / 视频插件） | `app/src/router.ts` |
| 主布局（三栏 / 三模式） | `app/src/components/layout/MainLayout.vue` |
| 需求唯一入口 | `app/src/stores/orchestrator.ts` → `dispatch()` |
| 开发者工具闭环 | `app/src/stores/devmode.ts` → `generateWithTools()` |
| 模型工具循环 | `app/src/stores/toolLoop.ts` → `runModelToolLoop()` |
| 工具注册表 | `app/src/stores/toolRegistry.ts` → `executeTool()` |
| 专业模式执行体 | `app/src/stores/agent.ts` → `routeAndSend()` |
| 意图识别 | `app/src/stores/requirement.ts` / `stores/requirement/*` → `analyzeIntent()` |
| 构建状态机 | `app/src/stores/build.ts` |
| Rust 命令注册 | `app/src-tauri/src/lib.rs` → `generate_handler!`（444 项） |
| 构建分派 | `app/src-tauri/src/commands/build.rs` → `start_build()` |
| 构建器 | `app/src-tauri/src/builder/`（cpp17 / python / web_exe / apk） |
| 模型调用层 | `app/src-tauri/src/brain.rs` + `anthropic.rs` |
| 主循环驱动 | `app/src-tauri/src/orchestrator.rs` + `kernel/`（Driver / TaskBudget / Reflector） |
| 内嵌网关 | `app/src-tauri/src/gateway/` |
| 免费算力巡航 | `app/src-tauri/src/gateway/cruise.rs` → `spawn_cruise()` |
| 自动任务调度 | `app/src-tauri/src/agent_schedule.rs` + `app/src/stores/agentSchedule.ts` |
| 多专家 / 圆桌 | `app/src-tauri/src/experts.rs`、`roundtable.rs` |
| Office / PDF / 海报工具 | `app/src-tauri/src/office_kit.rs`、`pdf_kit.rs`、`poster_kit.rs` |
| 插件运行时 / exe 插件 | `app/src-tauri/src/plugin_runtime.rs`、`commands/exe_plugin.rs` |
| 技能系统 | `app/src-tauri/src/skills.rs` + `skills/builtin_docs.rs`（v23 / 54 个） |
| 安全审批门 | `app/src-tauri/src/security/gate.rs` |
| 发版构建 | `app/scripts/build-release.ps1` |

## 架构原则（贯穿全仓库）

1. **磁盘源码是唯一真相**：`start_build` 按 `src/` 实际扩展名纠正构建类型；声明 `cpp17` 但没有 `.cpp` 直接拒绝。
2. **重操作分级**：`compile` 必须具备前置条件（本会话已落盘源码）；空目录不编译“秒退假程序”。
3. **语言物理绝缘**：`prepare_project_src` 写入前把其它语言残留源码备份到 `.wte-backup/`。
4. **产物命名解耦**：物理名走 `.wte/meta.json` 的 `product`，展示名走 `productTitle` / `title`。
5. **安全底线不可绕过**：键鼠 / 剪贴板 / 窗口前置等动作必须经 `security::gate` 一次性 Token 审批；LOLBins 黑名单覆盖插件导入与 `open_app`。
6. **端口永不写死**：网关 8787 被占用时自动上浮 8788–8791，运行期自动改写，落盘归一。
7. **验证先行**：提交前三关 `vue-tsc --noEmit`、`vitest`、`cargo test --all-targets -j 1` 全绿。
8. **本地提交不发远端**、发版只走 `app/scripts/build-release.ps1`、版本号统一 `9.3.2 / V9.3`。

## 约定

- 文档中的路径均相对仓库根目录。
- 「已闭环」= 前端入口、后端命令、持久化/产物、失败兜底四段都在代码中有对应；「部分闭环」= 主链存在但边界或兜底缺失。
- 统计数字以 `app/src/data/qa-stats.json` 为权威值；改动统计口径时同步 `docs/FEATURE_SUMMARY.md`、`docs/dashboard.html` 与本 Wiki。

> 历史版本：v5.1.1 旧 Wiki 归档在 [`archive-v5.1.1/`](archive-v5.1.1/)；V9.0 版核心文档口径已在本版更新为 V9.3.2。
