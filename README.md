# 🏭 WebToExe AI 软件工厂

> **WebToExe: An all-in-one AI software factory that turns plain text into standalone Windows executables.**
>
> Zero-setup, fully automatic. One prompt → C++ / Python / H5 app compiled into a runnable `.exe` — with an Ed25519-signed auto-updater.

一句话生成并编译本地软件。零环境、全自动，支持 C++ / Python / H5 极速出包！

## ✨ 核心特性
- **多模式工作台**：儿童模式（极简漂亮 UI）、专业模式（网页 AI 白嫖）、开发者模式（API 极速直连）。
- **全自动流水线**：自动建目录、语法预检门禁、本地 g++ 编译、运行探针测试。
- **智能自愈闭环**：编译报错自动回传 AI 重写，支持检查点一键回滚。
- **物理级防呆**：彻底解决 C++ 控制台乱码、自动防止秒退黑框。
- **密码学更新**：自带 Ed25519 签名与自动更新升级链路。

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