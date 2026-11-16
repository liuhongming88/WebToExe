# 06 · 运行、构建与排障

## 1. 环境要求

| 项 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 x64 |
| Node.js | 18+（推荐 20 LTS） |
| Rust | stable（`rustup`） |
| Tauri CLI | `@tauri-apps/cli` 2.x（随 npm 依赖安装） |
| WebView2 | Windows 自带 / 安装器会嵌入 Bootstrapper |
| C++ 工具链 | MinGW g++（平台可自动下载，仓库根有 `mingw64-13.2.0.7z`） |
| Python | 可选，Python 技能打包时需要 |

## 2. 常用命令

```powershell
cd app
npm install

# 仅前端（http://localhost:1420）
npm run dev

# 完整桌面应用
npx tauri dev

# 类型检查 + 生产构建
npm run build

# 前端单测（vitest）
npm test

# Rust 单测
cd src-tauri
cargo test --lib

# 打包 NSIS 安装包
cd ..
npx tauri build
```

产物路径：

```
app/src-tauri/target/release/bundle/nsis/WebToExeLhm_<version>_x64-setup.exe
```

## 3. 关键配置

### 3.1 `app/src-tauri/tauri.conf.json`

| 配置 | 值 / 说明 |
|---|---|
| `productName` | `WebToExeLhm` |
| `identifier` | `com.liuhongming88.webtoexelhm` |
| `build.beforeDevCommand` | `npm run dev` |
| `build.beforeBuildCommand` | `npm run build` |
| `build.beforeBundleCommand` | `node scripts/sign-self-before-bundle.mjs` |
| `build.frontendDist` | `../dist` |
| 主窗口 | 1200×800，最小 800×600，`visible: false`（首帧回执后显示） |
| 窗口装饰 | `decorations: false`（自绘标题栏） |
| bundle targets | `nsis` |
| updater | minisign 公钥 + Gitee `latest.json` |
| NSIS | `installMode: currentUser`，简体中文 |

### 3.2 `app/src-tauri/Cargo.toml`

- crate：`lib` 名 `web_to_exe_lib`，`staticlib + cdylib + rlib`；
- 核心依赖：`tauri 2`、`tokio`、`reqwest`（rustls）、`axum`（含 ws）、`tower-http`、`zip`、`sevenz-rust`、`minisign`、`sha2`、`pelite`、`image`、`windows-sys`；
- release profile：`opt-level = 2`、`lto = true`、`strip = true`、`codegen-units = 1`。

### 3.3 `app/src-tauri/capabilities/`

| 文件 | 权限范围 |
|---|---|
| `default.json` | 主窗口：核心命令、事件、窗口、Webview、通知、对话框、更新、进程 |
| `web-chat.json` | 子 Webview：仅允许加载指定 AI 站点并回传事件 |

## 4. 数据与配置目录

### 4.1 `%APPDATA%/WebToExeLhm/`

| 路径 | 内容 |
|---|---|
| `toolchains/installed.json` | 已安装工具链元数据 |
| `toolchains/android/apk-template.apk` | 安卓 WebView 壳模板 |
| `skills/<id>.md` | 技能库 |
| `brain.json` | 模型通道配置（Provider / Base URL / Key） |
| `envs.json` | OpenCV / FFmpeg 等扩展环境 |
| `qt_env.json` | Qt 环境 |
| `workspace.json` | 工作区记忆 |
| `adapters_override.json` | 自愈后的站点选择器覆盖 |
| `model_stats.json` | 模型战绩 |
| `history.json` | 最近项目 |
| `memory/env_memory.json` | 环境经验 |
| `memory/user_prefs.json` | 用户偏好 |
| `memory/error_fixes.json` | 踩坑修复 |

### 4.2 项目内

| 路径 | 内容 |
|---|---|
| `src/main.cpp` / `src/main.py` / `src/index.html` | 入口源码 |
| `.wte/meta.json` | 项目元信息（`title` 决定产物中文名） |
| `src/` 备份 | 整份写入前的自动备份 |
| `dist/` | 构建产物 |

### 4.3 前端 `localStorage`

`__wte_devmode`（开发者模式）、`__wte_brain_selfedit`（源码自举开关）、`__wte_brain_autocombo`（组合技能自动触发）、主题 / 儿童模式 / 引导状态等。

## 5. 脚本与 CI

### 5.1 `app/scripts/`

| 脚本 | 用途 |
|---|---|
| `sign-self-before-bundle.mjs` | 打包前对自身 exe 签名 |
| `aggregate_reports.mjs` | 聚合测试 / 运行报告 |
| `gen-splash-video.py` | 生成启动动画视频 |
| `make-kid-demo-exe.sh` | 生成儿童模式演示 exe |
| `test-toolknit-plugin.mjs` | 插件运行时联调 |
| `wte-e2e-phone.mjs` | 手机端 E2E（含 `[BUILD]` 流校验） |

### 5.2 `.github/workflows/`

| 工作流 | 作用 |
|---|---|
| `release.yml` | 安装依赖 → `tauri-action` → 注入签名私钥 → 构建 NSIS → 创建 Release |
| `reports-aggregate.yml` | 聚合报告 |

## 6. 排障 FAQ

### 6.1 粘贴一大段文字却触发 `[BUILD]` / 报「找不到 main.cpp」

**已修复（v8.0）**：

1. 大段纯文本（>100 字且无执行词）判定为 `CHAT_ONLY`，只对话；
2. `compile` / `build` 工具增加磁盘源码前置校验，空目录 / 缺入口文件返回 `NO_SOURCE_CODE`；
3. 工具循环结束但本会话没有成功 `write_file / apply_patch` 时，跳过可见构建；
4. Rust `start_build` 对 `web_exe` / `html_apk` 也补上 `PROJECT_NO_SOURCE` 硬断言。

看到以下日志属于正常拦截，不是报错：

```
[CHAT] 意图判定：CHAT_ONLY（大段纯文本，未包含执行指令）→ 仅对话，不写文件、不编译
[CHAT] 本轮没有 write_file / apply_patch 落盘成功，已跳过编译（不调用编译器）
```

### 6.2 构建报 `PROJECT_NO_SOURCE`

- 确认 `src/` 下存在对应入口：
  - C++：`src/main.cpp` 或任意 `.cpp/.cc/.cxx/.c`
  - Python：`src/*.py`
  - Web：`src/index.html`
- 平台拒绝在空目录 / 缺入口时调用编译器，这是预期行为。

### 6.3 技能状态与磁盘源码不一致

平台以磁盘源码为唯一真相：

- `src/` 只有 `.py` → 强制 Python 流水线；
- `src/` 只有 `.html` → 强制 `web_exe`；
- 声明 `cpp17` 但无 C/C++ 源码 → 直接拒绝。

日志会出现「技能状态与磁盘源码不一致，已按 src/ 实际文件改为…」。

### 6.4 本地网关连不上 / `Failed to fetch`

- 8787 被占用时端口自动顺延（8787→8791 递增），并自动改写本机请求地址，以日志打印的真实端口为准；
- 前端本地网关请求应走 `proxy_gateway_get`（Rust 代理），禁止前端直连硬编码端口；
- 私有源 / 免费池节点状态在扩展中心「统一算力调度台」查看；改 Key 去全局设置「我的模型源」（极客保险箱）；
- 检查设置页 Base URL / Key / Model；
- 主通道失败会自动切备用通道（超时 10s），私有节点 429 / 超时自动降级免费池，日志有黄色 `[WARN]`。

### 6.5 编译 C++ 报缺头文件 / 缺库

1. 让主脑调用 `check_env` 确认缺什么；
2. `install_env` 静默安装（`lib:<name>` / `toolchain:<id>`）；
3. 重新 `compile`；
4. 也可在环境体检面板点「一键修复」。

### 6.6 APK 打包失败

- 未检测到安卓环境时，平台自动降级为 Windows Web 桌面应用（`web_exe`）；
- 需要真正 APK 时，确认 `src/index.html` 存在且移动端技能已挂载。

### 6.7 首次启动黑屏

- 主窗口默认隐藏，前端首帧回执 `app_front_ready` 后显示；
- 1200ms 兜底强制显示；
- 若仍黑屏，检查前端控制台错误 / 资源加载失败。

### 6.8 测试失败排查顺序

```powershell
cd app
npx vue-tsc --noEmit          # 类型
npx vitest run tests/<file>   # 单文件
npx vitest run                # 全量
cd src-tauri
cargo test --lib
```

## 7. 修改代码时的约定

| 约定 | 说明 |
|---|---|
| 单一入口 | 新需求必须经 `orchestrator.dispatch()` |
| 结构化错误 | 前端只按 `code` 分支，不匹配文案 |
| 磁盘真相 | 构建类型按 `src/` 实际源码判定 |
| 重操作分级 | `compile` 必须先有成功落盘 |
| 默认安全 | 危险开关默认关闭，必须显式授权 |
| 不新增依赖 | 优先复用现有工具与标准库 |
| 测试先行 | 改工具循环 / 意图 / 构建必须补对应 spec |
