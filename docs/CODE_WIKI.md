# WebToExeLhm Code Wiki

> 代码基线：**8.5.0（V9.0 免费算力巡航引擎已落地）** · 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**
>
> 本页是 Code Wiki 入口。完整分章文档位于 [`docs/code-wiki/`](code-wiki/README.md)。
>
> 核对时间：2026-11-25 · 静态盘点：Rust `#[test]` 1002 + `#[tokio::test]` 63 / 前端 186 个 spec、1900 个 `it()` / IPC 注册 283（前端 `api/` 层 325 处 invoke 调用）

## 分章索引

| 章节 | 内容 |
|---|---|
| [README](code-wiki/README.md) | Wiki 索引、一分钟读懂仓库、关键入口速查、架构原则 |
| [01 整体架构](code-wiki/01-architecture.md) | 分层、进程模型、三种工作模式、启动流程、目录结构 |
| [02 前端设计](code-wiki/02-frontend.md) | 启动链路、Pinia stores 分组、三栏布局、IPC 封装、关键调用链 |
| [03 后端设计](code-wiki/03-backend.md) | 283 个 IPC handler、模块职责、构建流水线、错误与事件、数据目录 |
| [04 多智能体与工具循环](code-wiki/04-agent-tool-loop.md) | 总控、L1–L7 意图识别、toolRegistry、toolLoop、验收门禁、自愈 |
| [05 插件、技能、网关与更新](code-wiki/05-plugins-gateway-update.md) | 内嵌网关、多源调度、WS 多端、插件运行时、技能库、福利雷达、签名发版 |
| [06 运行、构建与排障](code-wiki/06-build-run-troubleshooting.md) | 环境、命令、环境变量、数据目录、14 条 FAQ、发版检查清单 |
| [07 V8.5 审计报告（历史）](code-wiki/07-v85-audit.md) | V8.5 版本一致性、改动、P0/P1/P2 问题（历史存档） |
| [08 互联网采集能力](code-wiki/08-web-acquisition.md) | 10 个开源采集项目分析、`web_acquire` 统一路由、安装与合规 |
| [09 书籍转技能](code-wiki/09-book-to-skill.md) | book-to-skill 方法论、`book_extract` 知识通道 |
| [10 Windows 效率工具箱](code-wiki/10-windows-toolbox.md) | Everything / Upscayl / Tailscale 等工具接入 |
| [11 免费算力巡航引擎](code-wiki/11-free-compute-cruise-engine.md) | V9.0 四大机制、402/429 调度、雷达与自动领取、控制台 |
| [12 L6 意图理解评估与 V9.0 差距](code-wiki/12-l6-intent-v9-gap.md) | 意图理解真实能力栈、L1–L6 达标判定、V9.0 逐项差距、P0/P1/P2 修复清单 |
| [13 自然语言理解升级方案](code-wiki/13-natural-language-understanding.md) | 「听不懂人话」根因、Intent IR、槽位补全、多意图拆解、纠正学习与分阶段落地 |

## 一句话定位

WebToExeLhm 是一个「网页 / API 大模型 → 本地可执行程序」的工业级流水线工作台：
描述需求 → 拿到源码 → 落盘 → 本地编译 → 失败自愈 → 产物验证 → 交付 exe / apk。

## 架构速览

```
Vue 3 组件
  → Pinia（orchestrator · agent · devmode · toolLoop · build ...）
    → Tauri IPC（api/ 层 325 处 invoke / 后端注册 283）
      → Rust commands/*
        → builder/（cpp17 · python · web_exe · apk）
        → gateway/（内嵌 OpenAI 兼容网关 + WS 多端）
        → gateway/cruise.rs（V9.0 免费算力巡航：雷达 / 冷却切换 / 自动领取）
        → plugin_runtime / skills / security / toolchain / memory / reports
```

## 三种模式

| 模式 | 生成通道 | 入口 |
|---|---|---|
| 儿童模式 | 网页 / API | `KidHome.vue` |
| 专业模式 | 网页 AI（RPA） | `MainLayout.vue` + 内嵌网页 |
| 开发者模式 | OpenAI 兼容网关 + 工具闭环 | `DevTerminal.vue` |

## V9.0 主要变化（免费算力巡航引擎）

1. **失败分类器**：402/响应体额度错误 → 30 分钟长冷却；429/408/5xx/连接失败 → 5 分钟；4xx 配置错误不重试也不惩罚节点；
2. **健康轮询切换**：`stream_auto` 失败自动换下一个健康节点，两轮全灭给友好提示，不把 402/429 原文抛给用户；
3. **全网雷达**：后台 6h 搜 GitHub/Gitee `free-api` / `llm-proxy`，解析 README 的 BaseURL/Key，`/v1/models` 探活后入发现池并热重载；
4. **自动领取**：网页 AI Webview 注入点击脚本，回传额度；若页面暴露 BaseURL/Key，探活通过后 DPAPI 加密并自动合成 API 配置；
5. **极客控制台**：扩展中心新增「巡航引擎」Tab，实时展示今日新池 / 已领额度 / 健康节点 / 冷却事件流；
6. **儿童模式窗口**：全窗口保留唯一 36px 自绘标题栏（logo + 🚀 退出 + 最小化/最大化/关闭），标题栏跟随主题；儿童模式白底 + 魔法主题色描边；
7. **L6 账本常开**：`budget.json enabled` 只控制强制预算/反思，不再控制记账；L6 关闭也统计轮次/Token/金额，新增 `kernel_ledger_summary`（近 24h）与面板汇总，修复“账本零产出”。

## 已知最大缺口（详见 07）

1. 多端协同主脑桥只发 ack + 编译 Hello World，未真正执行用户 prompt；
2. V8.5 新增 Rust / Go / 嵌入式领域只有技能模板，没有构建器；
3. 编译参数 TOML 档位仍是 TODO；
4. README / FEATURE_SUMMARY / dashboard 版本与测试数字过期。

## 历史版本

- v5.1.1 旧 Wiki：`docs/code-wiki/archive-v5.1.1/`
- v8.2 功能总结：`docs/FEATURE_SUMMARY.md`（版本口径已过期，内容可作追溯）
