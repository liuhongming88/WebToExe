# WebToExeLhm Code Wiki

> 面向开发者的代码地图：项目整体架构、模块职责、关键类与函数、依赖关系、运行方式、已知问题与功能闭环。
>
> 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
> 代码基线：`9.0.1`（V9.0 巡航引擎、L6 接线与三大优先功能均已落入工作区）
>
> 文档核对时间：2026-11-27。核对方式：直接阅读源码 + 静态盘点（`generate_handler!` / 测试文件 / 模块目录）。
> 静态口径：Rust `#[test]` **1002** + `#[tokio::test]` **63** / 前端 spec **186** 个、`it()` **1900** 处 / IPC 注册 **283** 个 handler（前端 `api/` 层 **325** 处 invoke 调用）/ Rust 源文件 **132** 个 / 前端 stores **87** 个、utils **50** 个、Vue 组件 **76** 个。

## 文档索引

| 章节 | 内容 | 适用场景 |
|---|---|---|
| [01 整体架构](01-architecture.md) | 分层、进程模型、三种工作模式、启动流程、目录结构 | 第一次接触仓库 |
| [02 前端设计](02-frontend.md) | 启动链路、Pinia stores 分组、组件布局、IPC 封装、关键流程 | 改 UI / 改状态机 |
| [03 后端设计](03-backend.md) | 283 个 IPC handler、模块职责、构建流水线、错误与事件、数据目录 | 改 Rust / 加命令 |
| [04 多智能体与工具循环](04-agent-tool-loop.md) | 总控、意图识别、toolRegistry、toolLoop、自愈与验收门禁 | 改 Agent / 修工具调用 |
| [05 插件、技能、网关与更新](05-plugins-gateway-update.md) | 内嵌网关、多源调度、插件运行时、技能库、福利雷达、发版签名 | 做生态 / 发版 |
| [06 运行、构建与排障](06-build-run-troubleshooting.md) | 依赖、命令、环境变量、数据目录、FAQ | 本地跑起来 / 出包 |
| [07 V8.5 审计报告（历史）](07-v85-audit.md) | V8.5 版本一致性、改动、Bug/优化清单；**当前状态请看 12** | 追溯历史问题 |
| [08 互联网采集能力](08-web-acquisition.md) | 10 个开源采集项目分析、统一 `web_acquire` 路由、安装与合规 | 做数据采集 / 增强联网能力 |
| [09 书籍转技能](09-book-to-skill.md) | book-to-skill 方法论梳理、平台化改造、`book_extract` 与知识通道 | 做知识库 / 把书变成技能 |
| [10 Windows 效率工具箱](10-windows-toolbox.md) | 10 个工具的接入决策、Everything/Upscayl/Tailscale 命令 | 找文件 / 图片放大 / 异地组网 |
| [11 免费算力巡航引擎](11-free-compute-cruise-engine.md) | V9.0 四大机制：全网雷达、自动领取、402/429 冷却切换、极客控制台 | 改网关调度 / 做免费池 / 排查 402 |
| [12 L6 意图理解评估与 V9.0 差距](12-l6-intent-v9-gap.md) | 意图理解真实能力栈、L1–L6 达标判定、V9.0 蓝图逐项差距、P0/P1/P2 修复清单 | 评智能度 / 排 V9 计划 / 验收 |
| [13 自然语言理解升级方案](13-natural-language-understanding.md) | 为什么 V9.0 智能体「听不懂人话」、意图 IR、槽位补全、多意图拆解、语义层接线与分阶段落地 | 提升理解力 / 改意图链路 / 做语义解析 |

## 一分钟读懂仓库

```
用户需求
  ├─ 开发者模式：DevTerminal → orchestrator.dispatch → devmode.generateWithTools
  │                → runModelToolLoop → toolRegistry（write_file / compile / finish）
  ├─ 专业模式：内嵌网页 AI（RPA 桥接）→ 抓码 → 落盘 → 本地编译 → 失败回灌修复
  └─ 儿童模式：极简 UI → 同一条构建流水线
        ↓
  Rust 构建器（cpp17 / python / web_exe / html_apk）
        ↓
  dist/<产物>.exe 或 app.apk + 构建日志 / 运行探针 / 签名更新
```

## 关键入口速查

| 关注点 | 入口文件 |
|---|---|
| 前端根组件 | `app/src/App.vue` |
| 主布局（三栏 / 三模式） | `app/src/components/layout/MainLayout.vue` |
| 需求唯一入口 | `app/src/stores/orchestrator.ts` → `dispatch()` |
| 开发者工具闭环 | `app/src/stores/devmode.ts` → `generateWithTools()` |
| 模型工具循环 | `app/src/stores/toolLoop.ts` → `runModelToolLoop()` |
| 工具注册表 | `app/src/stores/toolRegistry.ts` → `executeTool()` |
| 专业模式执行体 | `app/src/stores/agent.ts` → `routeAndSend()` |
| 意图识别 | `app/src/stores/requirement.ts` → `analyzeIntent()` / `classifyUserIntent()` |
| 构建状态机 | `app/src/stores/build.ts` |
| Rust 命令注册 | `app/src-tauri/src/lib.rs` → `invoke_handler!` |
| 构建分派 | `app/src-tauri/src/commands/build.rs` → `start_build()` |
| 构建器 | `app/src-tauri/src/builder/`（cpp17 / python / web_exe / apk） |
| 模型调用层 | `app/src-tauri/src/brain.rs` |
| 主脑协议循环 | `app/src-tauri/src/orchestrator.rs` |
| 内嵌网关 | `app/src-tauri/src/gateway/` |
| 免费算力巡航引擎 | `app/src-tauri/src/gateway/cruise.rs` → `spawn_cruise()` |
| 巡航控制台 | `app/src/components/hub/CruiseConsole.vue` + `stores/cruise.ts` |
| 统一采集路由 | `app/src-tauri/src/commands/web_acquire.rs` |
| 书籍抽取（book-to-skill） | `app/src-tauri/src/commands/book_extract.rs` |
| Windows 效率工具桥 | `app/src-tauri/src/commands/external_tools.rs` |
| 插件运行时 | `app/src-tauri/src/plugin_runtime.rs` |
| 安全审批门 | `app/src-tauri/src/security/gate.rs` |

## 架构原则（贯穿全仓库）

1. **磁盘源码是唯一真相**：构建前 `start_build` 会按 `src/` 实际扩展名纠正构建类型，声明 `cpp17` 但没有 `.cpp` 直接拒绝，不允许“猜一个语言硬编”。
2. **重操作分级**：`compile` 必须满足前置条件（本会话已落盘源码），否则结构化拒绝；空目录不会编译出“秒退假程序”。
3. **语言物理绝缘**：`prepare_project_src` 写入前把其它语言残留源码备份到 `.wte-backup/` 并移走，清理前一律先备份。
4. **产物命名解耦**：物理名走 `.wte/meta.json` 的 `product`，列表展示名走 `productTitle` / `title`；两者分开服务文件系统与用户可读性。
5. **安全底线不可绕过**：键鼠 / 剪贴板 / 窗口前置等动作必须经 `security::gate` 一次性 Token 审批；高危插件裸暴露键鼠方法直接拒绝加载。
6. **端口永不写死**：网关 8787 被占用时自动上浮 8788–8791，运行期 `rewrite_local_url()` 自动改写请求地址，落盘时 `canonical_local_url()` 归一回 8787。

## 约定

- 文档中的路径均相对仓库根目录；代码链接使用行号区间，便于跳转。
- 「已闭环」= 前端入口、后端命令、持久化/产物、失败兜底四段都可在代码中找到；「部分闭环」= 主链存在但边界或兜底缺失；「演示/缺失」= 只有占位逻辑。
- 详细问题与优先级见 [07 V8.5 审计报告](07-v85-audit.md)。

> 历史版本：v5.1.1 的旧 Wiki 已归档在 [`archive-v5.1.1/`](archive-v5.1.1/)，仅作追溯参考。
