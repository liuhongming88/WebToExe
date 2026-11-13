# WebToExeLhm Code Wiki

> 版本：4.6.0 · 技术栈：Tauri 2 + Rust + Vue 3 + Pinia + TypeScript
>
> 本文档描述仓库的整体架构、模块职责、关键函数、依赖关系与运行方式，并记录静态分析中发现的问题与修复。

---

## 1. 项目概览

WebToExeLhm 是一个「网页大模型 → 本地可执行程序」的自动流水线工作台。

它不提供模型，也不要求用户会编程。用户只需在右侧内嵌的 AI 网页（豆包 / DeepSeek 等）里描述需求，平台就会：

1. 通过 RPA 桥接脚本自动填入 Prompt、抓取网页返回的代码；
2. 把代码写入本地工程的 `src/`（支持整文件写入与 SEARCH/REPLACE 增量补丁）；
3. 调用本地工具链编译成 Windows `.exe`，或把单文件 H5 页面套壳成安卓 `.apk`；
4. 运行探针 / 测试用例验证产物；
5. 失败时把编译器报错清洗后回传给网页大模型，最多重试 5 轮。

三种编译目标：

| 目标 | 触发条件 | 实现 |
|---|---|---|
| Windows EXE（控制台 / GUI / Qt） | 技能为 `cpp_*` | `builder/cpp17.rs`（g++ + windres + windeployqt） |
| Windows EXE（Python） | 技能为 `python` | `builder/python.rs`（PyInstaller） |
| Android APK（H5 套壳） | 技能为 `mobile_web` | `builder/apk.rs`（zip 替换壳模板） |

---

## 2. 系统架构

```
┌──────────────────────────── 前端 app/ (Vue3) ────────────────────────────┐
│  Header ── MainLayout ──┬── ConsolePanel（执行日志）                      │
│                        ├── CodePreview（代码预览 / 产物中心 / 游戏大厅）   │
│                        └── RightPanel（内嵌 AI 网页 webview）              │
│                                                                          │
│  stores: agent(主循环) · build(构建态) · skills(技能) · webchat(网页)      │
│          ingest(落盘) · preview · project · runtime · log · toast ·       │
│          kidmode · toolchain · envs · theme                              │
└───────────────┬───────────────────────▲──────────────────────────────────┘
       invoke()│ 命令 45+              │ 事件 build://* toolchain://* web-ai-*
┌───────────────▼───────────────────────┴──────────────────────────────────┐
│                        Tauri 后端 app/src-tauri (Rust)                    │
│  commands/  project · build · android · brain · toolchain · app           │
│  builder/   cpp17 · python · apk                                         │
│  toolchain/ manager · manifest        security/ 路径沙箱                  │
│  skills.rs · brain.rs · web_sites.rs · qt.rs · ext_env.rs · events.rs     │
│  error.rs（AppError）                                                     │
└──────────────────────┬───────────────────────────┬───────────────────────┘
                       │ spawn g++ / windres / pip │ WebView2 子窗口 + 桥接 JS
                       ▼                           ▼
                %APPDATA%/WebToExeLhm/...         豆包 / DeepSeek 网页
```

### 核心数据流

```
用户需求 → agent.enqueue → routeAndSend
        → 桥接脚本填 Prompt（系统协议 + 技能约束 + RAG 上下文 + 需求）
        → 网页生成 → web-ai-code 事件 → ingest.apply
        → write_code（cpp / python / html 三种落盘策略）
        → build.start → Rust 构建流水线 → build://done
        → 探针 / 测试用例通过 → success；失败 → squash_errors → 回传网页重试
```

---

## 3. 目录结构

```
d:\WebUI编译器\
├── app\                              前端 + Tauri 工程
│   ├── src\
│   │   ├── App.vue                   全局入口（主题、事件注册）
│   │   ├── main.ts / router.ts       createApp + 两条路由（/ 和 /settings）
│   │   ├── api\  invoke.ts, events.ts
│   │   ├── stores\  14 个 Pinia store
│   │   ├── components\ layout / chat / code / kid / common / workbench
│   │   └── views\   SettingsView.vue
│   ├── src-tauri\
│   │   ├── src\      Rust 源码（见 §5）
│   │   ├── resources\ adapters.json（网页站点选择器）
│   │   └── tauri.conf.json
│   └── tests\        vitest 单测
├── toolchains\android-shell\         可编译的极简 WebView 壳工程
└── docs\CODE_WIKI.md                 本文档
```

---

## 4. 前端设计

### 4.1 启动链路

`main.ts` → `createApp(App)` + `createPinia()` + `router` → `App.vue` 在 `setup` 阶段调用 `theme.init()`（避免首帧闪白），`onMounted` 注册 `build.bind()` / `toolchain.bind()` / `agent.bind()` 与 `tray-toast` 监听。

路由只有两条：`/` → `components/layout/MainLayout.vue`，`/settings` → `views/SettingsView.vue`。

### 4.2 状态层（Pinia）

| Store | 职责 | 主要依赖 |
|---|---|---|
| `agent.ts` | 主循环状态机、队列、RPA 发送、自愈、API 兜底、预评审 | build, ingest, preview, skills, webchat, runtime, log, project, brain API |
| `build.ts` | 构建发起与终态判定（`stateOf()` 只认结构化 code） | api, project, skills |
| `skills.ts` | 技能列表 / 当前技能 / 语言（cpp / python / html） | api |
| `webchat.ts` | 右侧子 Webview 挂载、站点切换、`attach()`、`brainAsk()`、`sendPrompt()` | api |
| `ingest.ts` | 代码落盘收敛点：`apply()` → `writeCode` → 预览 → 校验 → `build.start` | api, project, preview, skills, build |
| `preview.ts` | 中栏代码与历史版本、补丁高亮 | — |
| `project.ts` | 目录选择、校验、历史项目 | api |
| `runtime.ts` | 产物运行探针状态 | api |
| `log.ts` | 日志环形缓冲，上限 **1000** 条 | — |
| `toast.ts` | 全局轻提示，4 秒自消失、同文案去重 | — |
| `kidmode.ts` | 儿童模式开关 + 技能锁定 | skills |
| `toolchain.ts` | 工具链状态刷新 | api |
| `envs.ts` / `theme.ts` | 第三方环境 / 主题 | api / localStorage |

依赖方向为单向：`agent` 是编排层，只被组件消费，不反向依赖组件。

### 4.3 Agent 主循环状态机

`AgentPhase = idle | waiting | compiling | testing | cooldown | success | failed | paused`

关键常量（`stores/agent.ts`）：

| 常量 | 值 | 含义 |
|---|---|---|
| `MAX_ROUNDS` | 5 | 编译失败回传重试上限 |
| `COOLDOWN_MIN/MAX` | 15s / 30s | 两轮之间的随机冷却，防封 |
| `PROBE_MS` | 3000 | 产物探针超时 |
| `SQUASH_MIN_CHARS / LINES` | 400 / 15 | 超过才压缩报错 |
| `PRE_REVIEW_MAX` | 1 | 编译前静态评审最多打回 1 次 |
| `RPA_TIMEOUT_MS` | 30000 | 副脑 RPA 通道超时 |

迁移主线：`waiting`（等网页输出）→ `compiling`（本地编译）→ `testing`（探针）→ `cooldown` → 回到 `waiting`；成功进 `success`，轮次耗尽进 `failed`。

### 4.4 队列与跨语言调度

`enqueue(list)` 写入 `queue` / `queueTotal`，并记录 `queuePrevSkill`。

`runQueueHead()` 在 `queueTotal > 1` 时调用 **`inferSkill()`** 按需求关键词自动挂载技能：

| 命中 | 技能 | 产物 |
|---|---|---|
| `h5 / 手机端 / 移动端 / 安卓 / apk / webview` | `mobile_web` | `dist/app.apk` |
| `python / py 脚本 / .py` | `python` | `dist/*.exe` |
| `qt / qt6` | `cpp_qt` | `dist/*.exe`（Qt 部署） |
| `窗口 / 图形界面 / gui / win32` | `cpp_gui` | `dist/*.exe`（`-mwindows`） |
| 其它 | `cpp_console` | `dist/*.exe` |

单任务不切换（尊重用户手动选择）。队列收工或中止后 `restoreQueueSkill()` 还原入队前技能，避免状态漂移。

### 4.5 网页桥接（webchat）

- `attach()`：按当前容器矩形调用 `mount_web_chat`，失败按 0/2/5/10s 退避重试。
- `brainAsk(prompt, timeoutMs)`：走 `send_web_brain_prompt`，等待 `web-ai-brain-reply` 事件拿文本（副脑 RPA 通道）。
- 桥接脚本由 Rust 端 `include_str` 注入（`src-tauri/resources/`），前端不持有脚本源码。
- `setOverlay(true)`：打开 HTML 弹窗时临时隐藏原生子 Webview，否则会被原生图层遮挡。

### 4.6 组件清单

| 组件 | 职责 |
|---|---|
| `layout/MainLayout.vue` | work-zone（左日志 + 中预览或儿童主页）+ 右侧网页；挂载各 Modal、ToastHost、OnboardingOverlay |
| `layout/Header.vue` | 项目选择 / 最近项目 / 技能下拉 / 站点切换 / 儿童模式开关 / 另存为 |
| `chat/ConsolePanel.vue` | 执行日志；儿童模式下整块隐藏 |
| `code/CodePreview.vue` | 代码预览（Monaco，300ms 防抖）、产物中心、`.apk` 一键安装按钮、游戏大厅 |
| `workbench/RightPanel.vue` | 内嵌 AI 网页容器 |
| `kid/KidHome.vue` | 儿童主页：大输入框 + 语音 / 拍照 / 变出游戏 / 体验通道 |
| `common/OnboardingOverlay.vue` | 首启引导蒙层（只盖工作区，右侧网页可操作） |
| `common/ToastHost.vue` | 全局 Toast |
| `workbench/*Modal.vue` | Qt / 第三方环境 / 安卓环境配置引导 |

### 4.7 儿童模式

`kidmode.enabled` 持久化到 `localStorage`。开启时：

- `MainLayout` 隐藏 `ConsolePanel` + `CodePreview`，改渲染 `KidHome`；
- 自动锁定 `cpp_gui` 技能（产物必为图形窗口），退出时还原之前的技能；
- 编译失败在状态行显示可爱话术，不暴露红色报错；
- 网页未登录时显示「🎁 体验点我」，走副脑 API 兜底生成，按天限 3 次。

---

## 5. 后端设计

### 5.1 模块拓扑与命令

`lib.rs` 声明模块并注册 45+ 命令（`invoke_handler`），按模块分组：

| 模块 | 命令（摘） |
|---|---|
| `commands::project` | `pick_project_dir`、`validate_cpp_project`、`write_code`、`analyze_project`、`read_project_files`、`read_project_sources`、`*_code_history`、`get_recent_projects` |
| `skills` | `get_skills`、`read_skill`、`pick_skill_package`、`install_skill_package`、`uninstall_skill` |
| `qt` / `ext_env` | `get_qt_env`、`save_qt_env`、`get_ext_envs`、`save_ext_env` |
| `commands::toolchain` | `get_toolchain_status`、`install_toolchain`、`cancel_toolchain_install`、`uninstall_toolchain` |
| `commands::build` | `start_build`、`cancel_build`、`open_output_dir`、`list_artifacts`、`run_artifact`、`save_output_as`、`run_exe_probe`、`run_test_cases` |
| `commands::android` | `adb_check`、`adb_install` |
| `commands::app` | `get_app_info`、`clear_cache`、`get_storage_usage`、`package_self`、`mount_web_chat`、`set_web_chat_bounds`、`set_web_chat_visible`、`send_web_prompt`、`send_web_brain_prompt`、`extract_web_dom`、`close_web_chat`、`save_adapter_override`、`pick_image`、`open_url`、`send_web_image`、`force_extract_web_code` |
| `commands::brain` | `get/save_brain_config`、`squash_errors`、`generate_via_api`、`route_prompt`、`select_project_files`、`review_code`、`heal_selector`、`pick_brain_pack`、`generate_test_cases`、`test_brain_connection`、`*_model_stat(s)` |
| `clipboard_watch` | `read_clipboard_code` |

### 5.2 三条构建流水线

**cpp17.rs** `run(app, build_id, root, output_dir, cancel, toolchain, manifest)`

阶段：`validating` → `checking_toolchain` →（缺失则 `installing_toolchain`）→ `compiling` → `done`。
编译前会扫描源码中的 `#include <opencv2/...` 与 Qt 引用，未配置则抛 `MISSING_EXT_ENV` / `MISSING_QT_ENV`；GUI 技能追加 `-mwindows` 并生成 `version.rc`（windres 注入 CompanyName / ProductVersion）；Qt 产物额外跑 `windeployqt`（失败记 `DEPLOY_FAILED`）。

**python.rs** `run(...)`
探测 `python` → 检查 PyInstaller（缺失自动 `pip install`，5 分钟超时）→ `python -m PyInstaller --onefile` → `dist/*.exe`。

**apk.rs** `run(app, build_id, root, output_dir, cancel)`
校验 `src/index.html` → 读 `%APPDATA%/WebToExeLhm/toolchains/android/apk-template.apk` → `spawn_blocking` 中复制 zip 全部条目、仅替换 `assets/www/index.html` → 输出 `dist/app.apk` → 回读校验。**无需 Android SDK**，JDK 只是可选提示。

### 5.3 工具链与环境

- `toolchain/manager.rs`：`app_data_root()` = `%APPDATA%/WebToExeLhm`；`toolchains/installed.json` 记录已装工具链，按 manifest 的 `required_files` 校验，暴露 `gpp_path`。
- `toolchain/manifest.rs`：构建期由 `build.rs` 生成 `toolchain-manifest.json` 并 `include_str!` 嵌入。
- `qt.rs`：校验 Qt 路径（绝对路径 + 存在性）。
- `ext_env.rs`：校验 OpenCV / FFmpeg 等扩展（如 `include/opencv2` 存在；发现 `vc16` 目录则提示改用 MinGW 版）。

### 5.4 事件系统（events.rs）

- `emit_build` → `build://<event>`，自动附加 `buildId`。
- `emit_toolchain` → `toolchain://<event>`，附加 `id`。
- **`batched_log_pump`**：子进程输出每 **100ms 或累积 20 行**合并为一条 `build://log`（多行用 `\n` 连接），退出前强制 `flush` 一次，末尾日志不会丢。

### 5.5 错误体系（error.rs）

```rust
pub struct AppError { code: String, message: String, detail: Option<String> }
```

序列化后前端拿到 `{ code, message, detail }`。**前端只按 `code` 分支，不匹配文案**——例如 `build.ts` 的 `stateOf()` 只把 `BUILD_CANCELED` 判为「已取消」，其余 `ok=false` 一律「失败」。

实际使用的错误码分组：

| 领域 | 错误码 |
|---|---|
| 写码 | `WRITE_CODE_INVALID`、`WRITE_CODE_FAILED`、`DIFF_FAILED`、`DIFF_FALLBACK_FULL` |
| 构建 | `BUILD_CANCELED`、`COMPILE_FAILED`、`DEPLOY_FAILED`、`PYTHON_NOT_FOUND`、`PYINSTALLER_INSTALL_FAILED`、`MISSING_QT_ENV`、`MISSING_EXT_ENV`、`MISSING_ANDROID_ENV`、`BUILD_TIMEOUT` |
| 产物 | `ARTIFACT_INVALID`、`ARTIFACT_RUN_FAILED`、`PROBE_INVALID`、`SAVE_FAILED` |
| 副脑 | `BRAIN_CONFIG_INVALID`、`BRAIN_UNAVAILABLE`、`BRAIN_BAD_RESPONSE`、`BRAIN_PACK_INVALID`、`API_FALLBACK_DISABLED`、`API_FALLBACK_EMPTY`、`API_FALLBACK_NO_CODE`、`HEAL_PARSE`、`HEAL_INVALID` |
| 技能 | `SKILL_INVALID`、`SKILL_NOT_FOUND`、`SKILL_BUILTIN`、`SKILL_PKG_IO`、`SKILL_PKG_INVALID` |
| 环境 | `QT_PATH_INVALID`、`EXT_ENV_INVALID`、`WEB_SITES_INVALID`、`PROJECT_PATH_INVALID`、`PROJECT_NO_SOURCE` |
| 其它 | `CANCELED`（遗留）、`PACKAGE_BUSY`、`PACKAGE_FAILED`、`IMAGE_IO`、`IMAGE_TOO_LARGE`、`URL_INVALID`、`HISTORY_NOT_FOUND` |

### 5.6 副脑（brain.rs）

OpenAI 兼容客户端，负责：报错清洗（`squash_errors`）、模型路由打分（`route_prompt` + `model_stats.rs`）、Project RAG 选文件（`select_project_files`）、静态审查（`review_code`）、RPA 自愈选择器（`heal_selector`）、测试用例生成、API 兜底生成（`generate_via_api`）。

三级降级（`agent.ts`）：RPA 30s 超时 → API 接口 → 本地正则 `local_squash`，保证主循环永不因副脑卡死。

---

## 6. 关键流程

### 6.1 正常生成

```
enqueue → routeAndSend（战绩选站 + 注入协议）
 → web-ai-code → ingest.apply → write_code
 → build.start → cpp17/python/apk → build://done(ok)
 → 探针 / 测试 → success → 队列下一项
```

### 6.2 RPA 自愈

```
input-missing / 15s 抓不到回复
 → 提取精简 DOM（≤5000 字）+ 失效选择器 → brain.heal_selector
 → 拿到 new_selector → save_adapter_override 持久化 → 重试
 → 每站点每类仅 1 次，仍失败则交用户介入
```

### 6.3 API 兜底（儿童体验通道）

网页未就绪且配置了 `apiFallback.enabled` → `fallbackToApi(需求)` → `generate_via_api` 返回代码 → `applyCode` → 编译，闭环与正常流程一致。

---

## 7. 数据与配置

### 7.1 `%APPDATA%/WebToExeLhm/`

| 文件 / 目录 | 内容 |
|---|---|
| `toolchains/installed.json` | 已安装工具链元数据 |
| `toolchains/android/apk-template.apk` | 安卓 WebView 壳模板 |
| `skills/<id>.md` | 技能库（内置 5 篇，可导入 zip 扩展） |
| `brain.json` | 副脑配置（RPA / API / 自定义扩展） |
| `envs.json` | OpenCV / FFmpeg 等扩展环境 |
| `qt_env.json` | Qt 环境 |
| `workspace.json` | 工作区记忆 |
| `adapters_override.json` | 自愈后的选择器覆盖 |
| `model_stats.json` | 模型战绩 |
| `history.json` | 最近项目 |

### 7.2 前端 localStorage

`webtoexe.has_logged_in`（首启引导）、`webtoexe.skill.current`、`webtoexe.kidmode.enabled`、`webtoexe.kidmode.prevSkill`、`webtoexe.kidmode.trial`、`webtoexe.debate.ui`。

---

## 8. 依赖关系

**Rust（`Cargo.toml`）**：`tauri 2`（tray-icon / unstable）、`tokio`（full）、`reqwest`（rustls，副脑 API）、`zip`（APK 结构替换）、`sevenz-rust`（工具链 7z 解压）、`sha2` + `hex`（校验和）、`walkdir`、`clipboard-win`（剪贴板抓码）、`serde/json`、`thiserror`、`uuid`、`dirs`、`base64`、`dunce`。

**前端（`package.json`）**：`@tauri-apps/api`、`plugin-notification / process / updater`、`monaco-editor`、`highlight.js`、`markdown-it`、`pinia`、`vue-router`；测试用 `vitest` + `@vue/test-utils`。

---

## 9. 运行与构建

```powershell
# 开发
cd app; npm run dev          # 仅前端
cd app; npx tauri dev        # 完整应用

# 验证
cd app; npm run build        # vue-tsc --noEmit + vite build
cd app; npm test             # vitest
cd app\src-tauri; cargo test # Rust 单测

# 打包安装包
cd app; npx tauri build      # 产物：app\src-tauri\target\release\bundle\nsis\WebToExeLhm_<ver>_x64-setup.exe
```

安卓壳模板（首次启用 H5 打包前执行一次）：

```powershell
powershell -ExecutionPolicy Bypass -File toolchains\android-shell\build.ps1
```

前置：JDK 17（约 300MB）、Android SDK（约 3GB）、Gradle 8.x（或直接用 Android Studio 打开该目录 Build APK）。

---

## 10. 扩展指南

- **新增技能**：在 `skills.rs` 的 `BUILTIN_SKILLS` 加 `(文件名.md, 常量)`，前端 `skills.ts` 的 `language` 归一化补一档；若需要新构建目标，在 `builder/` 加流水线并在 `commands/build.rs` 的 `start_build` 分派。
- **新增网页站点**：编辑 `src-tauri/resources/adapters.json`（选择器、语音偏好等），自愈结果会写入 `adapters_override.json` 覆盖。
- **新增第三方库**：在 `ext_env.rs` 加校验规则（检查 include / lib 特征目录），编译前扫描头文件引用即可自动拼装 `-I` / `-L`。

---

## 11. 静态分析发现的问题与修复

### 已修复

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 1 | 队列模式从不切换技能 | 多语言队列（C++/Python/H5）全部沿用同一技能，Python 与 APK 无法产出 | 新增 `inferSkill()`，队列模式逐任务自动挂载；收工后还原 |
| 2 | `apk.rs` 取消返回 `CANCELED`，前端只认 `BUILD_CANCELED` | 取消 APK 构建被误判为「构建失败」，可能触发无谓的回传重试 | 统一为 `BUILD_CANCELED` |
| 3 | `kidmode` 在已使用 GUI 技能时进入儿童模式，遗留上次的 `prevSkill` | 退出儿童模式可能还原成上个会话的旧技能 | 进入时清空遗留记忆 |
| 4 | 前端日志上限 400 与性能规格 1000 不一致 | 长跑挂机时日志过早丢失上下文 | 上限提至 1000，并同步单测断言 |
| 5 | `console-panel` 单测在 jsdom 中触发 Tauri IPC 未处理异常 | 测试退出码非 0，"全绿"不成立 | mock `@tauri-apps/api/event` |

### 待办 / 技术债

- `error.rs` 已完成统一枚举，但仍有 `CANCELED`（被 `BUILD_CANCELED` 取代后遗留）等个别不一致码，建议后续全量收敛。
- `builder/` 内仍有同步 `std::fs` 调用（路径校验、快照打包），处于 blocking 线程或低频路径，未强制异步化。
- `web_ai_bridge.js` 的观察器 / 定时器清理与回复提取上限（50K 字）尚未实现。
