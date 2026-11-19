# WebToExeLhm Code Wiki

> 代码基线：**8.4.26 + V8.5 未发版改动** · 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
>
> 本页是 Code Wiki 入口。完整分章文档位于 [`docs/code-wiki/`](code-wiki/README.md)。
>
> 核对时间：2026-11-19 · 实测：Rust 709 passed / 前端 1206 passed / 0 failed

## 分章索引

| 章节 | 内容 |
|---|---|
| [README](code-wiki/README.md) | Wiki 索引、一分钟读懂仓库、关键入口速查、架构原则 |
| [01 整体架构](code-wiki/01-architecture.md) | 分层、进程模型、三种工作模式、启动流程、目录结构 |
| [02 前端设计](code-wiki/02-frontend.md) | 启动链路、Pinia stores 分组、三栏布局、IPC 封装、关键调用链 |
| [03 后端设计](code-wiki/03-backend.md) | 232 个 IPC 命令、模块职责、构建流水线、错误与事件、数据目录 |
| [04 多智能体与工具循环](code-wiki/04-agent-tool-loop.md) | 总控、L1–L7 意图识别、toolRegistry、toolLoop、验收门禁、自愈 |
| [05 插件、技能、网关与更新](code-wiki/05-plugins-gateway-update.md) | 内嵌网关、多源调度、WS 多端、插件运行时、技能库、福利雷达、签名发版 |
| [06 运行、构建与排障](code-wiki/06-build-run-troubleshooting.md) | 环境、命令、环境变量、数据目录、12 条 FAQ、发版检查清单 |
| [07 V8.5 审计报告](code-wiki/07-v85-audit.md) | 版本一致性、V8.5 改动、P0/P1/P2 问题、功能闭环矩阵、修复顺序 |
| [08 互联网采集能力](code-wiki/08-web-acquisition.md) | 10 个开源采集项目分析、`web_acquire` 统一路由、安装与合规 |

## 一句话定位

WebToExeLhm 是一个「网页 / API 大模型 → 本地可执行程序」的工业级流水线工作台：
描述需求 → 拿到源码 → 落盘 → 本地编译 → 失败自愈 → 产物验证 → 交付 exe / apk。

## 架构速览

```
Vue 3 组件
  → Pinia（orchestrator · agent · devmode · toolLoop · build ...）
    → Tauri IPC（api/invoke.ts，232 个命令）
      → Rust commands/*
        → builder/（cpp17 · python · web_exe · apk）
        → gateway/（内嵌 OpenAI 兼容网关 + WS 多端）
        → plugin_runtime / skills / security / toolchain / memory / reports
```

## 三种模式

| 模式 | 生成通道 | 入口 |
|---|---|---|
| 儿童模式 | 网页 / API | `KidHome.vue` |
| 专业模式 | 网页 AI（RPA） | `MainLayout.vue` + 内嵌网页 |
| 开发者模式 | OpenAI 兼容网关 + 工具闭环 | `DevTerminal.vue` |

## V8.5 主要变化

1. **SendInput 全链路**：废弃 `mouse_event` / `keybd_event`，新增组合键、窗口前置、剪贴板写入，全部接入审批门；
2. **模型兼容性修复**：`max_tokens.max(256)` + temperature 自适应重试 + 手动配置同步顶层字段；
3. **新领域意图**：L4 增加运维部署 / 数据分析 / 游戏服务端 / 区块链 / Go 后端 / 嵌入式；
4. **多端协同主脑桥**：`task:start` 优先级改为主脑桥 → 真实 g++ → demo，`artifact:get` 真实扫描；
5. **产物命名收敛**：Python 用 `product_name()`、剥离重复 `.exe` 后缀、换需求清除旧 `productTitle`；
6. **轨迹打通**：intent / 编译中 / 完成或失败节点补 `traceEvent`。

## 已知最大缺口（详见 07）

1. 多端协同主脑桥只发 ack + 编译 Hello World，未真正执行用户 prompt；
2. V8.5 新增 Rust / Go / 嵌入式领域只有技能模板，没有构建器；
3. 编译参数 TOML 档位仍是 TODO；
4. README / FEATURE_SUMMARY / dashboard 版本与测试数字过期。

## 历史版本

- v5.1.1 旧 Wiki：`docs/code-wiki/archive-v5.1.1/`
- v8.2 功能总结：`docs/FEATURE_SUMMARY.md`（版本口径已过期，内容可作追溯）
