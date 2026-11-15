# WebToExeLhm Code Wiki（v8.0）

> 面向开发者的代码地图：项目整体架构、模块职责、关键类与函数、依赖关系、运行方式与常见坑。
>
> 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**；版本：`8.0.0`。

## 文档索引

| 章节 | 内容 | 适用场景 |
|---|---|---|
| [01 整体架构](01-architecture.md) | 分层、数据流、三种工作模式、目录结构 | 第一次接触仓库 |
| [02 前端设计](02-frontend.md) | 启动链路、stores、组件、IPC 封装、关键流程 | 改 UI / 改状态机 |
| [03 后端设计](03-backend.md) | 命令注册、构建流水线、事件、安全、错误体系 | 改 Rust / 加命令 |
| [04 多智能体与工具循环](04-agent-tool-loop.md) | 总控、意图路由、toolLoop、toolRegistry、编译门禁 | 改 Agent / 修工具调用 |
| [05 插件、技能、网关与更新](05-plugins-gateway-update.md) | 插件运行时、技能库、内嵌网关、记忆、发布签名 | 做生态 / 发版 |
| [06 运行、构建与排障](06-build-run-troubleshooting.md) | 依赖、配置、命令、数据目录、FAQ | 本地跑起来 / 出包 |

## 一分钟读懂仓库

```
用户需求
  ├─ 开发者模式：DevTerminal → 总控 dispatch → 工具闭环（写文件→编译→修复→finish）
  ├─ 专业模式：内嵌网页 AI（RPA 桥接）→ 抓码 → 落盘 → 本地编译
  └─ 儿童模式：极简 UI → 同一构建流水线
        ↓
  Rust 构建器（cpp17 / python / web_exe / html_apk）
        ↓
  dist/<产物>.exe 或 app.apk + 构建日志 / 探针 / 签名更新
```

## 关键入口速查

| 关注点 | 入口文件 |
|---|---|
| 前端根组件 | `app/src/App.vue` |
| 需求唯一入口 | `app/src/stores/orchestrator.ts` → `dispatch()` |
| 模型工具循环 | `app/src/stores/toolLoop.ts` → `runModelToolLoop()` |
| 工具注册表 | `app/src/stores/toolRegistry.ts` → `executeTool()` |
| 开发者终端 | `app/src/components/dev/DevTerminal.vue` |
| 构建状态机 | `app/src/stores/build.ts` |
| Rust 命令注册 | `app/src-tauri/src/lib.rs` → `invoke_handler!` |
| 构建分派 | `app/src-tauri/src/commands/build.rs` → `start_build()` |
| 构建器 | `app/src-tauri/src/builder/` |
| 内嵌网关 | `app/src-tauri/src/gateway/` |
| 插件运行时 | `app/src-tauri/src/plugin_runtime.rs` |

## 约定

- 文档中的路径均相对仓库根目录。
- 「物理绝缘」原则：技术栈以磁盘源码为唯一真相，不信任前端技能残留状态。
- 「重操作分级」原则：`compile` 等重操作必须先满足前置条件（本会话已落盘源码），否则直接结构化拒绝。

> 历史版本：v5.1.1 的旧 Wiki 已归档到 [`archive-v5.1.1/`](archive-v5.1.1/)，仅作追溯参考；当前有效文档以本目录章节为准。
