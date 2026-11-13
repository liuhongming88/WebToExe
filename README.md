# 🏭 WebToExe AI 软件工厂

> **WebToExe: An all-in-one AI software factory that turns plain text into standalone Windows executables.**
>
> Zero-setup, fully automatic. One prompt → C++ / Python / H5 app compiled into a runnable `.exe` — with an Ed25519-signed auto-updater.

一句话生成并编译本地软件。零环境、全自动，支持 C++ / Python / H5 极速出包！

## 🖼️ 实拍截图（均为真实运行 / 真实编译产物）

| 3 秒赛博星空启动动画 | 三栏工作台主界面 | 儿童模式真实编译出的 exe |
| --- | --- | --- |
| ![](docs/media/splash.png) | ![](docs/media/main-ui.png) | ![](docs/media/kid-game.png) |

> 右图是 WebToExe 儿童模式实际编译出的 `猜数字大挑战.exe`（804,994 B）运行截图 —— 由本地 g++ 静态链接 `web_exe_loader.cpp` + `kid.ico` 真实编译，不是效果图。

## ✨ 核心特性
- **多模式工作台**：儿童模式（极简漂亮 UI）、专业模式（网页 AI 白嫖）、开发者模式（API 极速直连）。
- **全自动流水线**：自动建目录、语法预检门禁、本地 g++ 编译、运行探针测试。
- **智能自愈闭环**：编译报错自动回传 AI 重写，支持检查点一键回滚。
- **物理级防呆**：彻底解决 C++ 控制台乱码、自动防止秒退黑框。
- **密码学更新**：自带 Ed25519 签名与自动更新升级链路。
- **自身完整性校验（v6.3.0）**：release 版启动最早期用 minisign 验签自身，被篡改即拒绝启动。
- **插件管家自主吞噬（v6.3.0）**：本地程序自动扫描 → 封装成插件 → 黑名单复验。

## 📦 下载安装与快速开始
1. 前往右侧 **Releases** 页面，下载最新的 `WebToExe_x.x.x_x64-setup.exe` 安装包，一路下一步即可。
2. 启动后播放 3 秒赛博星空启动动画（点击任意处可跳过），随后进入三栏工作台。
3. 在中间网页登录 DeepSeek / 豆包 / 通义千问任一账号，左侧点「新建项目」，然后直接对网页 AI 说需求（例如「用 C++ 写个贪吃蛇」）。
4. 代码会自动抓到右侧预览并编译；开启「AI 报错自动修复」可全自动跑到出 `.exe`。

> 顶栏可切换儿童模式（极简 UI）、专业模式（网页 AI）、开发者模式（API 直连）。

## 🚀 进阶玩法（极速白嫖）
强烈推荐搭配我们的 **[DSH 免费网关插件](https://gitee.com/WebToExe/dsh-ai-swe-full)** 使用！开启后可在开发者模式连接本地 `127.0.0.1:8787`，白嫖几十款免 Key 大模型！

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
[docs/dashboard.html](docs/dashboard.html) —— 单文件静态页，展示 v6.3.0 能力矩阵、流水线与交付质量指标（452 项 Rust 测试全绿、插件调用 267× 提速、安装包字节一致性等）。