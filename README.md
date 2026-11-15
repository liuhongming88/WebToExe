# 🏭 WebToExeLhm AI 软件工厂

> **WebToExeLhm: An all-in-one AI software factory that turns plain text into standalone Windows executables.**
>
> Zero-setup, fully automatic. One prompt → C++ / Python / H5 app compiled into a runnable `.exe` — with an Ed25519-signed auto-updater.

一句话生成并编译本地软件。零环境、全自动，支持 C++ / Python / H5 极速出包！

> **当前版本：V8.0.0（2026-11-15 正式封版，全平台统一 V8.0.0）**

## 🚀 V8.0.0 本版重点
- **统一意图分类**：CHAT / ANALYZE / CREATE / MODIFY / BUILD 五分类，杜绝粘贴文本误触发构建
- **编译等待真实 BuildDone**：失败结构化回灌，未成功禁止 `finish`
- **工具渐进式披露**：core / on-demand 两级 + `load_tool` 按需加载
- **ToolError(code/message/context)** 前后端统一，编译错误自动解析文件 / 行号 / 修复建议
- **任务队列**：排队 / 取消 / 断点续跑；项目记忆按项目根隔离持久化
- **专家中心**：6 位专家 + `@召唤` + 扩展中心 Tab；联邦报告 P1 采集 / P2 上行
- **窗口体验重构**：自绘单行标题栏（📱 手机直连紧贴最小化按钮左侧）、内嵌 AI 网页严格居中、启动即定位不再偏栏
- **多端协同**：手机扫码直连 / 配对码 + 二维码，手机端自动重连

## 🧠 软件功能总览（一句话定位 · 七大板块）

> **一句话定位**：网页大模型 → 本地可执行程序 的工业级自动流水线工作台。你不写代码，在右侧内嵌 AI 网页里描述需求，平台自动抓码、落盘、编译、验证、交付。

| # | 板块 | 亮点 |
|---|---|---|
| ① | 核心流水线 | 网页 → 可执行程序：RPA 桥接、Draft & Refine 缝合、verifyHooks 验证、产物管理 |
| ② | 多智体意图大脑 | 主脑 8 动作协议、感知四眼、结构化记忆召回、中途提问状态机、连读护栏 |
| ③ | 万物皆可插件生态 | 插件契约 v0.1、插件管家 Agent、主脑自主吞噬、LOLBins 黑名单、按需加载 |
| ④ | 本地 AI 算力总控台（v8.1） | 内置免 Key 免费池 ≥28 款 + 用户私有 Key/中转站多源聚合，auto 调度与断网限流自动降级，外部固定 Key 供 Cursor/Cline 直连 |
| ⑤ | 工具链与环境 | MinGW/Qt/Node/Python 检测、镜像源、环境体检、项目目录体检 |
| ⑥ | 体验与安全 | 启动屏、儿童模式、多 Tab 隔离、安全红线、仪表盘 |
| ⑦ | 发版形态 | NSIS + minisign Ed25519 签名、Gitee 发布通道、应用内自动更新 |

📚 **完整功能总结（七大板块详解）**：[docs/FEATURE_SUMMARY.md](docs/FEATURE_SUMMARY.md)

## ✨ 核心特性
- **多模式工作台**：儿童模式（极简漂亮 UI）、专业模式（网页 AI 白嫖）、开发者模式（API 极速直连）。
- **全自动流水线**：自动建目录、语法预检门禁、本地 g++ 编译、运行探针测试。
- **智能自愈闭环**：编译报错自动回传 AI 重写，支持检查点一键回滚。
- **物理级防呆**：彻底解决 C++ 控制台乱码、自动防止秒退黑框。
- **密码学更新**：自带 Ed25519 签名与自动更新升级链路。
- **自身完整性校验（V8.0.0）**：release 版启动最早期用 minisign 验签自身，被篡改即拒绝启动。
- **插件管家自主吞噬（V8.0.0）**：本地程序自动扫描 → 封装成插件 → 黑名单复验。

## 📦 下载安装与快速开始
1. 前往右侧 **Releases** 页面，下载最新的 `WebToExeLhm_x.x.x_x64-setup.exe` 安装包，一路下一步即可。
2. 启动后播放 3 秒赛博星空启动动画（点击任意处可跳过），随后进入三栏工作台。
3. 在中间网页登录 DeepSeek / 豆包 / 通义千问任一账号，左侧点「新建项目」，然后直接对网页 AI 说需求（例如「用 C++ 写个贪吃蛇」）。
4. 代码会自动抓到右侧预览并编译；开启「AI 报错自动修复」可全自动跑到出 `.exe`。

> 顶栏可切换儿童模式（极简 UI）、专业模式（网页 AI）、开发者模式（API 直连）。

## 🚀 进阶玩法（极速白嫖）
本地网关已内置在安装包里（`http://127.0.0.1:8787/v1`），启动即用，无需再装任何网关插件：
开发者模式连接本地 `127.0.0.1:8787`，即可白嫖几十款免 Key 大模型。

## 🎛️ 本地 AI 算力总控台（v8.1）：不用买付费中转站

> **内置聚合网关，支持无缝接入你的私有 Key 与全网免费池，断网限流自动切换，让 AI 永不断供！**

- **多源聚合**：内置免费池 + 你自己的 DeepSeek / 智谱 / 硅基流动 / 任意中转站，全部填进同一个本地网关，统一成一个模型池。
- **自动降级**：模型选 `auto` 时按健康度与延迟挑最快最稳的一款；遇到断网、429 限流、5xx 或首字超时，自动换下一个候选，跨渠道兜底不再「全灭 502」。
- **Key 安全**：私有 Key 用 Windows DPAPI 加密落盘（`%APPDATA%/WebToExeLhm/secrets/`），配置文件只存引用，明文不进磁盘、不进日志。
- **外部 Agent 直连**：设置页提供外部固定 Key，填进 Cursor / Cline / 任意 OpenAI SDK 的 Base URL + API Key，即可复用本机网关（内置池 + 私有源），无需额外中转站。
- **保存即生效**：在「设置 → 我的模型源」增删渠道后热重载模型池，无需重启网关。

## 🧑‍💻 本地开发
```bash
cd app
npm install
npm run dev                        # 仅前端 Vite（http://localhost:1420）
./node_modules/.bin/tauri.cmd dev  # 完整桌面应用（Windows）
npm run build                      # 类型检查 + 前端生产构建
npm test                           # 前端单元测试
cd src-tauri && cargo test --lib   # Rust 单元测试
```

## 🛠️ 技术栈
Tauri 2 + Rust + Vue 3 + TypeScript

## 📊 数据大屏看板
[docs/dashboard.html](docs/dashboard.html) —— 单文件静态页，展示 V8.0.0 能力矩阵、流水线与交付质量指标（621 项 Rust 测试 + 676 项前端测试全绿、插件调用 267× 提速、安装包字节一致性等）。