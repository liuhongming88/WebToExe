# 03 · 后端设计（Rust / Tauri 2）

> 代码根目录：`app/src-tauri/src`。入口：`main.rs` → `lib.rs::run()`。

## 1. 应用状态与命令注册

### 1.1 `AppState`（`lib.rs`）

| 字段 | 类型 | 作用 |
|---|---|---|
| `manifest` | `toolchain::Manifest` | 内置工具链清单 |
| `adapters` | `web_sites::Adapters` | 网页站点 + DOM 选择器 |
| `installs` | `Mutex<HashMap<String, Arc<AtomicBool>>>` | 工具链安装任务 / 取消标志 |
| `builds` | `Mutex<HashMap<String, Arc<AtomicBool>>>` | 构建任务 / 取消标志 |
| `build_output` | `BuildOutputStore` | 构建增量输出缓存（前端 yield 拉取） |

另有 `commands::orchestrator::OrchestratorState` 管理多任务主脑会话。

### 1.2 命令分组（`invoke_handler!`）

| 分组 | 代表命令 |
|---|---|
| `commands::project` | `pick_project_dir`、`create_auto_project`、`write_code`、`analyze_project`、`read_project_files`、`read_project_sources(_all)`、`probe_project_root`、`list/rollback/clear_snapshots`、代码历史 |
| `commands::build` | `start_build`、`prepare_project_src`、`cancel_build`、`get_build_output`、`list_artifacts`、`run_artifact`、`save_output_as`、`run_exe_probe`、`run_test_cases`、`apk_ready` |
| `commands::syntax_check` | `syntax_check`（g++ `-fsyntax-only` 快检） |
| `commands::brain` | `get/save_brain_config`、`squash_errors`、`generate_via_api`、`refine_code`、`chat_with_tools`、`dev_chat_with_tools`、`dev_generate_code`、`route_prompt`、`route_intent`、`free_pool_intent`、`review_code`、`heal_selector`、`generate_test_cases`、`*_model_stat(s)`、`fetch_gateway_models` |
| `commands::app` | 窗口 / 网页桥接：`mount_web_chat`、`set_web_chat_bounds`、`send_web_prompt`、`extract_web_dom`、`inject_real_enter/paste`、`force_extract_web_code`、`app_front_ready`、`package_self` |
| `commands::plugins` | 插件安装 / 开关 / 调用 / 发现 / `web_to_plugin`、`exe_to_plugin`、`auto_install_exe`、`scavenge_skill`、`assemble_combo_skill` |
| `commands::gateway` | `gateway_provider_health`、`proxy_gateway_get`（本地网关代理，根治 Failed to fetch）、多源聚合配置热重载 |
| `commands::fs` | `preview_local_file`、`open_local_path`、`reveal_local_path`（本地文件预览 / 系统程序打开 / 打开所在目录，v8.2） |
| `commands::toolchain` | `get_toolchain_status`、`install_toolchain`、`get_env_health`、`ensure_runtime`、`fix_all_env` |
| `commands::env` | `env_scan`、`install_missing_env`、`pick_model_file` |
| `commands::os_tools` | `os_move_file`、`os_delete_entry`、`os_open_app` |
| `commands::computer_use` | `computer_click/type_text/key_press/mouse_scroll/mouse_location/main_display_size`（必须经 `security_resolve`） |
| `skills` | `get_skills`、`read_skill`、`install/uninstall_skill`、`search_gitee_skills`、`install_skill_from_gitee` |
| `publish` / `bootstrap` | 发布配置 / 发布；Bootstrap 补丁读取 / 应用 / 回滚 |
| `memory` | `memory_load`、`memory_remember_*`、`memory_remove_*`、`memory_clear` |
| `plugin_runtime` | 由 `call_plugin_method` 调用 |

完整清单见 `app/src-tauri/src/lib.rs` 的 `invoke_handler!`（注册 200 条，`check_ipc` 核对前端直接调用 184 条 / 0 断链）。

## 2. 模块职责

| 模块 | 职责 | 关键类型 / 函数 |
|---|---|---|
| `builder/` | 4 条构建流水线 + 依赖抓取 + 审计 + 输出缓存 | `Cpp17Builder::run`、`PythonBuilder::run`、`WebExeBuilder::run`、`ApkBuilder::run`、`product_name()` |
| `builder/cpp17.rs` | g++ 编译、windres 资源、Qt 部署、依赖扫描 | `run()`、`find_gpp()`、`gpp_compile()`、`gpp_build()` |
| `builder/python.rs` | PyInstaller 单文件打包 | `run()` |
| `builder/web_exe.rs` | 把 `src/index.html` 通过 RCDATA 嵌入 Win32 启动器 | `run()` |
| `builder/apk.rs` | 复制 APK 壳模板、替换 `assets/www/index.html` | `run()` |
| `builder/apk_sign.rs` | APK 签名 | 签名辅助 |
| `builder/dep_fetch.rs` | 编译前依赖抓取 / 部署 | 依赖解析 |
| `builder/audit.rs` | 产物审计信息 | audit 结构 |
| `builder/yield_io.rs` | 构建输出环形缓存（前端增量拉取） | `BuildOutputStore` |
| `brain.rs` | 模型通道、意图路由、报错清洗、代码生成、主脑协议 | `chat_with_tools()`、`generate_dev_code()`、`route_intent()`、`squash_errors()`、`DEV_SYSTEM_*` |
| `orchestrator.rs` | 主脑 8 动作协议、观察 / 执行 / 编译 | `parse_action()`、`execute_action()`、`run_loop()`、`gpp_compile()` |
| `plugin_runtime.rs` | 插件 JSON-RPC 2.0 over stdio | `call_plugin_method` 运行时、handshake、流式帧 |
| `skills.rs` | 技能库（`%APPDATA%/WebToExeLhm/skills/*.md`） | `SkillMeta`、内置技能 |
| `memory.rs` | 三本长期记忆：env / prefs / fixes | `CAP = 500`、remember/remove |
| `security/` | 路径规范化、越界防护、键鼠审批 | `normalize_inside()`、`normalize_abs()`、`gate::request_approval()`、`security_resolve()` |
| `toolchain/` | 工具链清单与安装 | `ToolchainManager`、`Manifest` |
| `gateway/` | 内嵌 OpenAI 兼容网关（axum） | catalog / router / upstream / ws / quota / circuit / health / integrity / market / ratelimit |
| `web_sites.rs` | 站点适配器加载与覆盖 | `Adapters` |
| `qt.rs` / `ext_env.rs` | Qt / OpenCV / FFmpeg 环境校验 | 路径校验 |
| `bootstrap.rs` | 自身 Bootstrap 补丁 / 回滚 | read / apply / rollback / ask_ai |
| `publish.rs` | Gitee 发布配置与发布 | `publish_release()` |
| `updater_manifest.rs` | 生成 `latest.json`、读取 `.sig` | `createUpdaterArtifacts` |
| `exe_analysis.rs` | EXE 解析（Import Table / 版本资源 / 架构） | `analyze_exe` |
| `model_stats.rs` | 模型战绩打分与排序 | `rank()` |
| `reports.rs` | 运行报告聚合 | 报告生成 |
| `workspace.rs` | 工作区记忆 | 读写 |
| `events.rs` | 事件发射 + 日志批量泵 | `emit_build()`、`batched_log_pump` |
| `error.rs` | 统一错误类型 | `AppError` |
| `clipboard_watch.rs` | 按需读取剪贴板代码 | `read_clipboard_code` |
| `qt.rs` / `web_sites.rs` / `ext_env.rs` | 环境与站点配置 | 校验 / 保存 |

## 3. 构建流水线

### 3.1 类型与入口

`start_build(root, type, outputDir?, buildId?, mode?)`：

1. 校验 `type ∈ {cpp17, python, web_exe, html_apk}`；
2. `security::validate_project_root(root)` 校验项目根；
3. 输出目录必须在项目根内（防 `..` 越界）；
4. **磁盘源码硬断言**（磁盘是唯一真相）：
   - `src/` 只有 `.py` → 强制 `python`；
   - 声明 `cpp17` 但无 C/C++ 源码 → `PROJECT_NO_SOURCE`，禁止调用 g++；
   - 声明 `python` 但无 `.py` → `PROJECT_NO_SOURCE`；
   - `web_exe` / `html_apk` 无 `src/index.html` → `PROJECT_NO_SOURCE`；
5. 注册取消标志 → `spawn` 构建任务 → 按类型分派 Builder。

### 3.2 四条流水线

| 类型 | Builder | 阶段 | 产物 |
|---|---|---|---|
| `cpp17` | `Cpp17Builder::run` | validating → checking_toolchain →（installing_toolchain）→ compiling → collecting → done | `dist/<产物名>.exe` |
| `python` | `PythonBuilder::run` | validating → checking_toolchain → compiling → done | `dist/<产物名>.exe` |
| `web_exe` | `WebExeBuilder::run` | 读取 `src/index.html` → 下载外链资源 → 注入 CSP → windres RCDATA → g++ 启动器 | `dist/<产物名>.exe` |
| `html_apk` | `ApkBuilder::run` | 校验 `src/index.html` → 复制壳模板 → 替换 HTML → 签名 | `dist/app.apk` |

C++ 细节：
- 编译前扫描 `#include <opencv2/...`、Qt 引用，未配置则抛 `MISSING_EXT_ENV` / `MISSING_QT_ENV`；
- GUI 技能追加 `-mwindows` 并生成 `version.rc`（windres 注入版本信息）；
- Qt 产物额外 `windeployqt`，失败记 `DEPLOY_FAILED`；
- 产物名优先 `.wte/meta.json` 的 `title`（中文需求名）。

### 3.3 构建事件

| 事件 | 载荷 | 说明 |
|---|---|---|
| `build://progress` | `{ buildId, stage }` | 阶段推进 |
| `build://log` | `{ buildId, stream, line }` | 每 100ms 或 20 行合并 |
| `build://done` | `{ buildId, ok, code?, error?, auditDir? }` | 终态 |

前端 `build.ts` 用 `Map<buildId, tabId>` 精准投递，绝不全局广播。

## 4. 事件系统（`events.rs`）

- `emit_build(event, payload)` → `build://<event>`，自动附加 `buildId`；
- `emit_toolchain(event, payload)` → `toolchain://<event>`；
- `batched_log_pump`：子进程 stdout/stderr 合并批量推送，退出前强制 flush，末尾日志不丢。

## 5. 安全边界

### 5.1 路径沙箱（`security/mod.rs`）

- `normalize_abs`：逐组件折叠 `.` / `..`；
- `normalize_inside(root, rel)`：结果必须 `starts_with(root)`，否则 `PROJECT_PATH_INVALID`；
- 扫描跳过 `.git`、`node_modules`、`target`、`build`、`dist` 等目录；
- 工具层另有全路径拦截：只允许项目根 / 用户目录 / 临时目录，禁止 C 盘系统目录与项目骨架。

### 5.2 键鼠审批（`security/gate.rs`）

```
computer_click / type_text / key_press ...
 → request_approval：注册待审批操作 + 生成一次性 token
 → 发 security://approval 事件
 → 用户点【允许/拒绝】
 → security_resolve(op_id, approve, token)
 → oneshot 唤醒 → 真正执行或拒绝
```

主脑永远拿不到 token，无法自行放行。

### 5.3 其他红线

- 插件 `entry` 必须是插件目录内的相对路径；
- 插件 stderr 只收集、不进协议；
- 下载器：https + 域名白名单 + 200MiB 上限 + 防 Zip Slip；
- LOLBins 黑名单：禁止把系统自带工具误封装成插件；
- release 版启动最早期用 minisign 验签自身，被篡改即拒绝启动。

## 6. 工具链与环境

- `toolchain/manager.rs`：`app_data_root()` = `%APPDATA%/WebToExeLhm`；`toolchains/installed.json` 记录已装工具链；按 manifest `required_files` 校验；暴露 `gpp_path`。
- `toolchain/manifest.rs` + `build.rs`：构建期生成 / 嵌入 `toolchain-manifest.json`。
- `qt.rs`：Qt 路径必须绝对路径且存在。
- `ext_env.rs`：OpenCV / FFmpeg 等扩展校验（如 `include/opencv2` 存在；发现 `vc16` 目录提示改用 MinGW 版）。
- `commands::toolchain`：环境体检 `get_env_health`、静默安装 `ensure_runtime`、一键全修 `fix_all_env`。

## 7. 错误体系

```rust
pub struct AppError {
    pub code: String,          // 结构化错误码，前端只认 code
    pub message: String,       // 给用户看的中文说明
    pub detail: Option<String>,// 编译器输出 / 底层细节
}
```

| 领域 | 错误码 |
|---|---|
| 项目 / 源码 | `PROJECT_NOT_FOUND`、`PROJECT_NOT_SELECTED`、`PROJECT_PATH_INVALID`、`PROJECT_NO_SOURCE` |
| 构建 | `BUILD_CANCELED`、`BUILD_TIMEOUT`、`BUILD_NO_OUTPUT`、`COMPILE_FAILED`、`DEPLOY_FAILED`、`MISSING_QT_ENV`、`MISSING_EXT_ENV`、`MISSING_ANDROID_ENV` |
| 工具链 | `MANIFEST_INVALID`、`DOWNLOAD_FAILED`、`CHECKSUM_MISMATCH`、`EXTRACT_FAILED`、`REQUIRED_FILE_MISSING` |
| 模型 / 副脑 | `BRAIN_CONFIG_INVALID`、`BRAIN_UNAVAILABLE`、`BRAIN_BAD_RESPONSE`、`BRAIN_STREAM_INTERRUPTED`、`API_FALLBACK_EMPTY`、`API_FALLBACK_NO_CODE` |
| 插件 | `PLUGIN_BUSY`、`PLUGIN_RPC_TIMEOUT`、`PLUGIN_RPC_INTERNAL`、`PLUGIN_RESOURCE_EXCEEDED`、`PLUGIN_CONTRACT_INVALID` |
| 安全 | `SECURITY_DENIED`、`SECURITY_TOKEN_INVALID`、`COMMAND_NOT_ALLOWED` |
| 其它 | `INTERNAL_ERROR`、`CANCELED`、`SAVE_FAILED`、`URL_INVALID` |

前端约定：**只按 `code` 分支，不匹配文案**。例如 `isNoSourceBuild()` 只认 `PROJECT_NO_SOURCE` / `BOOTSTRAP_NO_SOURCE`，其余按失败处理。

## 8. 副脑与网关

- `brain.rs`：OpenAI 兼容客户端，负责报错清洗、模型路由打分、RAG 选文件、静态审查、选择器自愈、测试用例生成、API 兜底生成、工具循环对话（`chat_with_tools` / `dev_chat_with_tools`）；`route_intent()` 主意图识别 + 本地兜底 + `free_pool_intent` 免费池兜底。
- `gateway/`：内嵌 axum HTTP Server，8787 起动态绑定（占用自动顺延，请求前动态改写本机地址），提供 `/health`、`/v1/models`、`/v1/chat/completions`（SSE）、`/v1/usage`、`/v1/provider-health`、`/v1/ws`、插件市场、手机 H5 静态页；含统一算力池（私有源 + 内置免费池）、私有优先路由、配额、熔断、限流、完整性校验，详见 [05](05-plugins-gateway-update.md#8-统一算力池v81--v82)。
- `commands/fs.rs`：本地文件预览三命令——`preview_local_file`（图片返回 base64 / 文本返回内容，带大小与二进制防护）、`open_local_path`（系统默认程序）、`reveal_local_path`（打开所在目录并选中）；路径必须在项目根 / 用户目录白名单内。
