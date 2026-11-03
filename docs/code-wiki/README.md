# WebToExe Code Wiki

本 Wiki 是对仓库 `d:\WebUI编译器` 的结构化技术文档，覆盖产品定位、整体架构、前后端模块职责、关键类型与函数、IPC/事件契约、依赖关系、运行构建方式与验证结论。

- 文档快照：2026-11-02
- 对应代码版本：`app/package.json` 与 `app/src-tauri/Cargo.toml` → `0.1.0`
- 当前形态：**三栏智能体工作台**（左侧执行日志 / 中间代码预览 / 右侧 AI 网页，可切换 DeepSeek / Kimi / 通义千问 / CodeGeeX）
- 当前里程碑：多站点切换（站点清单与选择器由 `resources/adapters.json` 驱动）+ 网页桥接 + 自动托管闭环（抓码 → 写盘 → 编译 → 运行探针 → 报错回传）已落地

> 本 Wiki 只描述仓库中**实际存在**的代码。规划中但尚未实现的能力会在文中明确标注。

---

## 1. 文档索引

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [01-项目总览.md](./01-项目总览.md) | 产品定位、核心能力、完整用户链路、范围边界、目录地图、术语表 | 所有人（先读这篇） |
| [02-整体架构.md](./02-整体架构.md) | 分层架构、窗口与子 Webview 模型、线程/异步任务、自动与手动两条数据流、三套状态机、文件系统约定、安全模型 | 架构 / 后端 |
| [03-后端模块与关键代码.md](./03-后端模块与关键代码.md) | Rust 每个模块与命令的关键类型、函数、参数、行为与错误分支逐条说明 | 后端开发 |
| [04-前端模块与关键代码.md](./04-前端模块与关键代码.md) | Vue 入口、路由、API 封装、10 个 Pinia store、组件与视图、事件绑定生命周期 | 前端开发 |
| [05-IPC与事件契约.md](./05-IPC与事件契约.md) | 20 条命令、9 个事件、错误码全集、字段命名规则、时序图 | 前后端联调 |
| [06-依赖关系.md](./06-依赖关系.md) | npm/Cargo 依赖、模块依赖图、store 依赖图、运行时外部依赖 | 构建 / 部署 |
| [07-运行与构建.md](./07-运行与构建.md) | 环境要求、开发/构建/打包命令、数据目录、首次运行、故障排查 | 新人上手 / 发布 |
| [08-验证与已知问题.md](./08-验证与已知问题.md) | 已完成的验证项与证据、技术债/缺陷清单、功能边界、下一步建议 | 项目负责人 |

---

## 2. 一分钟速览

```
用户在右侧 DeepSeek 网页里提问
        │  ① 注入脚本监听输入框/发送按钮，回传 web-ai-user-prompt
        ▼
[主窗口内嵌子 Webview web-chat] ── core:event ──► [主窗口 Vue 前端]
        │  ② 输出稳定后提取最新 C++ 代码块，回传 web-ai-code
        ▼
[Pinia: agent] 自动托管状态机
        │  ③ write_code 写入 <项目>/src/main.cpp（自动备份 .bak）
        ▼
[Rust: start_build] → g++.exe 静态编译 → <项目>/dist/<项目名>.exe
        │  ④ build://log / build://progress / build://done 回传
        ▼
[Pinia: runtime] 运行探针（3s）→ 退出码/乱码/刷屏判定
        │  ⑤ 失败：延时 15~30s 后 send_web_prompt 回传报错
        ▼
   通过 → 顶栏「另存为」把 exe 复制到用户指定位置
```

核心产品承诺：**目标机器无需任何编译环境**。MinGW-w64 首次按需下载到 `%APPDATA%\WebToExe`，产物用 `-static` 静态链接，单文件 exe 可拷走即用。

---

## 3. 技术栈一览

| 层 | 技术 | 说明 |
|---|---|---|
| 桌面壳 | Tauri 2（Rust） | 主进程 + WebView2；主窗口 `main` 内嵌子 Webview `web-chat`（tauri Cargo feature `unstable`） |
| 后端 | Rust 2021 + tokio + reqwest + sevenz-rust + sha2 + clipboard-win | 命令层、下载安装、编译流水线、剪贴板监听、子 Webview 定位 |
| 前端 | Vue 3 + TypeScript + Vite 6 + Pinia + Vue Router（hash 模式） | 三栏工作台 + 设置页 |
| 网页桥接 | 注入 JS（`scripts/web_ai_bridge.js`） | MutationObserver 观察回复容器，回传代码与状态，代填/代发提示词，长文本支持附件与分段 |
| 打包 | NSIS（`bundle.targets=["nsis"]`，`installMode=currentUser`） | 已产出 `WebToExe_0.1.0_x64-setup.exe` |
| 外部工具链 | MinGW-w64 13.2.0（niXman，posix-seh-ucrt） | 运行时下载，非编译期依赖 |

---

## 4. 仓库目录地图（当前）

```
d:\WebUI编译器\
├─ app\                              # 应用源码（唯一活跃工程）
│  ├─ src\                           # Vue 前端
│  │  ├─ api\                        # invoke.ts（命令封装）/ events.ts（事件封装）
│  │  ├─ stores\                     # agent / build / ingest / log / preview /
│  │  │                              # project / runtime / theme / toolchain / webchat
│  │  ├─ components\
│  │  │  ├─ layout\                  # Header.vue / MainLayout.vue
│  │  │  ├─ chat\                    # ConsolePanel.vue（执行日志）
│  │  │  ├─ code\                    # CodePreview.vue（代码预览 + 版本回看）
│  │  │  ├─ workbench\               # RightPanel.vue（子 Webview 宿主容器）
│  │  │  ├─ ToolchainCard.vue
│  │  │  └─ ClipboardToast.vue
│  │  ├─ views\                      # SettingsView.vue
│  │  ├─ App.vue / main.ts / router.ts
│  ├─ src-tauri\                     # Rust 后端
│  │  ├─ src\
│  │  │  ├─ lib.rs / main.rs         # 应用装配与入口
│  │  │  ├─ error.rs / events.rs     # 错误码 / 事件发射
│  │  │  ├─ clipboard_watch.rs       # 剪贴板监听线程
│  │  │  ├─ security\mod.rs          # 路径规范化 / 源文件收集
│  │  │  ├─ commands\                # app / build / project / toolchain
│  │  │  ├─ toolchain\               # manager.rs / manifest.rs
│  │  │  └─ builder\cpp17.rs         # C++17 构建流水线
│  │  ├─ scripts\web_ai_bridge.js    # 注入 DeepSeek 页面的桥接脚本
│  │  ├─ resources\toolchain-manifest.json
│  │  ├─ capabilities\               # default.json / web-chat.json（权限基线）
│  │  ├─ build.rs / tauri.conf.json / Cargo.toml
│  │  └─ target\                     # 编译产物
│  ├─ dist\                          # 前端构建产物
│  └─ package.json / vite.config.ts / tsconfig*.json / make_icon.py
├─ demo\                             # 验证用 C++17 项目（含五子棋示例）
├─ docs\code-wiki\                   # 本 Wiki
├─ P0验证\                           # P0 验收报告与截图（历史快照）
├─ mingw64-13.2.0.7z                 # 离线工具链包（约 86 MB）
└─ 编译报告.md / 根目录截图
```

> 注意：仓库根目录**不是 Git 仓库**（无 `.git`），版本管理需自行初始化。

---

## 5. 关键术语

| 术语 | 含义 |
|---|---|
| 主窗口（`main`） | 带边框的 Tauri 主窗口，承载 Vue 三栏界面 |
| 网页子 Webview（`web-chat`） | 经 `Window::add_child` 内嵌在主窗口右栏的子 Webview，加载 AI 站点页面，由前端按 `#webview-container` 矩形定位与显隐 |
| 桥接脚本 | 注入网页的 IIFE，负责监听提问/输出、提取代码、回传事件、代填并发送提示词 |
| 托管（auto） | `agent` store 的自动闭环状态；非托管（manual）时只记录/预览，不自动写盘编译 |
| 工具链（toolchain） | 一套 MinGW-w64 编译器（`g++.exe`/`gcc.exe`/`ar.exe`），id 固定为 `mingw64-cpp17` |
| manifest | 内嵌 JSON 清单，声明下载地址、SHA-256、安装目录、必需文件 |
| installed.json | 安装记录数据库，用于「是否已安装 + 关键文件是否仍在」复验 |
| 构建类型 | `start_build` 参数 `type`，当前仅支持 `cpp17` |
| 产物 | `outputDir/<项目目录名>.exe`，默认 `outputDir = <项目根>/dist` |
| 运行探针 | 编译成功后短时启动 exe，捕获 stdout/stderr，判定崩溃/乱码/刷屏 |
| stage / phase | 构建阶段与托管阶段，用于前端进度与状态显示 |
| seq（提问序号） | 桥接脚本每次提问自增，用于过滤串轮代码 |

---

## 6. 阅读路线建议

- **接手项目 / 需求评审**：01 → 02 → 08
- **改后端（编译、下载、窗口、错误码）**：02 → 03 → 05
- **改前端（界面、托管状态机、事件）**：04 → 05 → 02（第 4 节数据流）
- **发版 / 打包**：06 → 07 → 08（第 3 节待办）
