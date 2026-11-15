# WebToExeLhm Code Wiki

> 版本：**8.0.0** · 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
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

## 最新修复（v8.0 · 重新出包）

针对「粘贴技术分析文本 → 直接触发 `[BUILD]` → 找不到 main.cpp」：

1. **CHAT_ONLY**：大段纯文本（>100 字且无执行词）只对话，不启动工具链；
2. **编译前置校验**：空目录 / 缺 `src/main.cpp` / `src/index.html` → `NO_SOURCE_CODE`，绝不调用编译器；
3. **重操作分级**：`compile` 必须先有本会话 `write_file / apply_patch` 成功落盘；
4. **收尾门禁**：工具循环没有落盘时跳过可见构建；
5. **后端硬断言**：Rust `start_build` 对 `web_exe` / `html_apk` 补上 `PROJECT_NO_SOURCE`。

详见 [04 多智能体与工具循环](code-wiki/04-agent-tool-loop.md#9-本次-bug-修复摘要)。
