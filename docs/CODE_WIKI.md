# WebToExeLhm Code Wiki

> 版本：**8.2.0** · 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
>
> 本页是 Code Wiki 入口。完整分章文档位于 [`docs/code-wiki/`](code-wiki/README.md)。

## 分章索引

| 章节 | 内容 |
|---|---|
| [README](code-wiki/README.md) | Wiki 索引与一分钟读懂仓库 |
| [01 整体架构](code-wiki/01-architecture.md) | 分层、三种工作模式、核心数据流、目录结构、架构原则 |
| [02 前端设计](code-wiki/02-frontend.md) | 启动链路、Pinia stores、组件、IPC / 事件、关键调用链、测试 |
| [03 后端设计](code-wiki/03-backend.md) | 命令注册、模块职责、四条构建流水线、安全、错误体系 |
| [04 多智能体与工具循环](code-wiki/04-agent-tool-loop.md) | 总控、意图判定、toolRegistry、toolLoop、编译门禁、自愈 |
| [05 插件、技能、网关与更新](code-wiki/05-plugins-gateway-update.md) | 插件运行时、技能库、内嵌网关、记忆、发布签名 |
| [06 运行、构建与排障](code-wiki/06-build-run-troubleshooting.md) | 环境、命令、配置、数据目录、CI、FAQ |

## 一句话定位

WebToExeLhm 是一个「网页 / API 大模型 → 本地可执行程序」的工业级流水线工作台：
描述需求 → 拿到源码 → 落盘 → 本地编译 → 失败自愈 → 产物验证 → 交付 exe / apk。

## 架构速览

```
Vue 3 组件
  → Pinia（orchestrator · agent · devmode · toolLoop · build ...）
    → Tauri IPC（api/invoke.ts）
      → Rust commands/*
        → builder/（cpp17 · python · web_exe · html_apk）
        → gateway/（内嵌 OpenAI 兼容网关）
        → plugin_runtime / skills / security / toolchain / memory
```

## 三种模式

| 模式 | 生成通道 | 入口 |
|---|---|---|
| 儿童模式 | 网页 / API | `KidHome.vue` |
| 专业模式 | 网页 AI（RPA） | `MainLayout.vue` + 内嵌网页 |
| 开发者模式 | OpenAI 兼容网关 + 工具闭环 | `DevTerminal.vue` |

## 最新修复（v8.2 · 当前版本）

**统一算力调度台与全链路预览**：

1. **双 UI 同源**：极客保险箱（设置 → 我的模型源）与统一算力调度台（扩展中心）数据打通，私有源保存即热重载同步调度列表；调度台只显示节点名称与健康度，明文 Key / endpoint 绝不外露，改密钥经齿轮跳回保险箱；
2. **私有优先、免费兜底**：`auto` / `fast` 先按健康度调度私有节点，429 / 5xx / 超时自动接续内置免费池；
3. **全链路预览与打开**：新增后端 `commands/fs.rs`（`preview_local_file` / `open_local_path` / `reveal_local_path`）与前端 `FilePreviewHost.vue`，聊天流路径胶囊 / 输入附件缩略图 / 产物悬停缩略图 + 📂 打开所在目录；
4. **「+」按钮边界**：开发者模式「+」仅作本次请求的操作对象，不改 `project.root`、不建骨架；新建项目只走左侧「新建项目」；
5. **8.1.x 回溯加固**：内嵌网页回归 WS_CHILD 容器（幽灵窗口闭环）、开发者模式硬隔离、网页监工 15s 硬兜底、端口顺延自动改写。

详见 [04 多智能体与工具循环](code-wiki/04-agent-tool-loop.md#10-v82-交互边界与预览链路)、[05 插件、技能、网关与更新](code-wiki/05-plugins-gateway-update.md#8-统一算力池v81--v82)。
