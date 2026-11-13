# WebToExeLhm Code Wiki

> 面向开发者的代码级说明文档。基于 **v5.1.1** 源码快照（2026-11-10）生成，描述的是"代码实际做了什么"，而不是产品宣传口径。
>
> 代码根目录：`app/`（前端 Vue3 + 后端 Tauri/Rust）；仓库根目录另有 `scripts/`（验收）、`toolchains/`（离线 Android 壳工程）、`updater/`（更新清单）与 `docs/`（方案与报告）。

## 这套文档怎么读

| 文档 | 回答的问题 | 适合谁 |
| --- | --- | --- |
| [01-项目总览](01-项目总览.md) | 这个项目是什么、解决什么问题、有哪些能力 | 所有人，先读这篇 |
| [02-整体架构](02-整体架构.md) | 分层、进程/线程模型、一次任务的完整数据流 | 新加入的开发者 |
| [03-后端模块与关键代码](03-后端模块与关键代码.md) | Rust 每个模块/命令/构建流水线怎么实现 | 后端开发 |
| [04-前端模块与关键代码](04-前端模块与关键代码.md) | Pinia store、组件、三模式、布局如何协作 | 前端开发 |
| [05-IPC与事件契约](05-IPC与事件契约.md) | 120 个命令、全部事件名与 payload、错误码 | 前后端联调 |
| [06-依赖关系](06-依赖关系.md) | npm/Cargo 依赖用途、模块依赖图、外部运行时 | 构建与排障 |
| [07-运行与构建](07-运行与构建.md) | 怎么跑起来、怎么打包、数据写到哪里 | 首次上手 |
| [08-验证与已知问题](08-验证与已知问题.md) | 测试怎么跑、验收分级、现存技术债 | 提交前自检 |

如果只想用 5 分钟建立心智模型，读下面的"一页速览"即可。

## 一页速览

WebToExeLhm 是一个 **Windows 桌面端"自然语言 → 可执行程序"的自动化编译工作台**：

1. 用户在输入框说需求（例如"做一个 3D 射击游戏"）。
2. 平台通过 **右侧内嵌 WebView** 打开网页版 AI（DeepSeek / 豆包 / Kimi / 千问等），用注入脚本自动代填 Prompt、点击发送、抓取回复里的代码块。
3. 代码落盘到用户选择的项目目录 `src/`，随后调用 **本地 MinGW g++** 或 **PyInstaller** 或 **APK 壳模板** 打包。
4. 编译失败时把真实 stderr 回灌给网页 AI 重写，最多 4 轮；网页路线全挂时降级到 **OpenAI 兼容 API 兜底**（本地 8787 免费池）。
5. 成功后运行产物做行为探针，输出到 `dist/`，可发布到 Gitee/GitHub Release。

三种互斥的界面模式：

- **儿童模式（kid）**：极简卡片，只保留"说出你想做的"。
- **专业模式（pro）**：默认模式，左日志 / 中对话 / 右网页 AI 三栏 + 代码预览与产物栏。
- **开发者模式（dev）**：暗色终端风格，绕过网页 RPA，直接走 API 生成 + 编译。

## 仓库地图

```text
WebUI编译器/
├── app/                         # 应用主体
│   ├── src/                     # Vue3 + TS 前端（25 个 Pinia store、25 个组件）
│   ├── src-tauri/               # Rust 后端（120 个 Tauri 命令）
│   │   ├── src/lib.rs           # 应用入口、AppState、命令注册
│   │   ├── src/commands/        # 命令层（project/build/app/brain/android/...）
│   │   ├── src/builder/         # 四条构建流水线 + dep_fetch + audit + gui_probe
│   │   ├── src/toolchain/       # MinGW 下载/校验/解压/状态
│   │   ├── src/skills.rs        # 技能（Prompt 包）系统 + Gitee 技能市场
│   │   ├── src/brain.rs         # 副大脑 / API 兜底 / 审查 / 辩论 / 路由
│   │   ├── resources/           # 内嵌适配器、工具链清单、网页注入脚本
│   │   └── capabilities/        # Tauri 权限（主窗口 / web-chat）
│   ├── tests/                   # 33 个 vitest 规格
│   └── package.json             # 5.1.1
├── scripts/acceptance/          # L1-L5 验收脚本
├── toolchains/                  # 离线资源（当前为 android-shell 壳工程）
├── updater/latest.json          # 自更新清单
└── docs/                        # 方案、报告、以及本 Wiki
```

## 版本与事实基准

| 项 | 值 | 位置 |
| --- | --- | --- |
| 应用版本 | `5.1.1` | [package.json](../../app/package.json)、[Cargo.toml](../../app/src-tauri/Cargo.toml)、[tauri.conf.json](../../app/src-tauri/tauri.conf.json) |
| 产品名 / 标识 | `WebToExeLhm` / `com.webtoexe.desktop` | tauri.conf.json |
| Tauri 命令数 | **120** | [lib.rs](../../app/src-tauri/src/lib.rs#L60-L181) |
| Pinia store | 25 个 `defineStore` + 13 个纯逻辑模块 | `app/src/stores/` |
| Vue 组件 | 25 个 | `app/src/components/` |
| 前端单测 | 33 个 `.spec.ts` | `app/tests/` |
| 构建目标 | `cpp17` / `python` / `web_exe` / `html_apk` | `builder/` 与 `commands/build.rs` |

> 维护提示：命令总数、store 数量、版本号会随迭代变化。更新本 Wiki 时优先核对 `lib.rs` 的 `generate_handler!`、`app/src/stores/` 文件清单与三处版本号。

## 术语表

| 术语 | 含义 |
| --- | --- |
| 主脑 / 网页 AI | 右侧 WebView 中的网页版大模型，负责生成代码 |
| 副大脑（brain） | 本地 OpenAI 兼容网关，负责报错清洗、审查、路由、API 兜底 |
| 桥接（bridge） | 注入到网页的 JS，负责填 Prompt、点击、抓代码、回传事件 |
| 技能（skill） | `%APPDATA%/WebToExeLhm/skills/` 下的 md Prompt 包，决定语言与代码规范 |
| 适配器（adapter） | 每个 AI 站点的 URL 与 DOM 选择器配置（`adapters.json`） |
| 轮次（round） | 一次"生成 → 落盘 → 编译"；上限 4 轮（`MAX_ROUNDS`） |
| 自愈（heal） | 编译失败后自动打回网页 AI 重写并重编 |
| 探针（probe） | 运行产物若干秒，判断是否秒退/崩溃 |
| 审计四件套 | `meta.json` / `output.log` / `stderr.log` / `cmdline.txt` |
| 降级 | 网页路线失败后切换 API / 免费池 / 本地正则兜底 |

## 文档约定

- 文件路径均相对仓库根目录，例如 `app/src/stores/agent.ts`。
- 行号仅作定位提示，重构后可能偏移，以符号名为准。
- "当前实现"描述代码事实；"设计意图"来自模块头注释与 `docs/` 方案文档，两者会明确区分。
- 不在本文档中复制大段源码，只给出符号、职责、契约与关键约束。
