# 03 后端设计

## 1. 模块地图

`app/src-tauri/src/lib.rs` 声明了全部模块（当前源文件 **178 个 `.rs`**，命令子模块 **64 个**）：

| 模块 | 文件 | 职责 |
|---|---|---|
| `builder` | `builder/*` | C++17 / Python / Web 套壳 / APK / 依赖部署 / yield 输出 |
| `brain` | `brain.rs` + `brain/{free_pool,routing,intent,tools}.rs` | 模型配置、chat / stream、tool_calls、代码生成与审查、测试生成；免费池在 `brain/free_pool.rs`，通道路由与熔断在 `brain/routing.rs` |
| `orchestrator` | `orchestrator.rs` | 多智能体总控协议（TaskStep / 分派 / 交棒 / 验收）；生产主循环为 brain 异步循环 + `kernel::Driver` |
| `kernel` | `kernel/*` | Driver、TaskBudget、TaskLedger、Reflector、limits 等循环内核组件 |
| `commands` | `commands/*`（64 个子模块） | **444 个** Tauri IPC handler（含巡航、exe 插件、自动任务、圆桌、Office/PDF/海报等） |
| `gateway` | `gateway/*` | 内嵌 axum 网关（11 条路由）、多源调度、健康、WS、手机遥控、免费算力巡航 |
| `security` | `security/*` | 项目根校验、审批门（一次性 Token）、契约预检 |
| `skills` | `skills.rs` + `skills/builtin_docs.rs` | 内置技能 54 个（v23）、外部技能安装、Gitee/GitHub 搜索 |
| `eng_skills` / `dev_expert_skills` / `gamedev_skills` | 同名 `.rs` | 工程技能、开发专家技能、游戏开发 80 技能包 |
| `skill_brain` | `skill_brain.rs` | 技能路由大脑：按需求推荐/挂载技能 |
| `plugin_runtime` | `plugin_runtime.rs` | 插件 JSON-RPC over stdio、进程池 LRU、看门狗、权限与沙箱 |
| `memory` / `hindsight` | `memory.rs` / `hindsight.rs` | 长期记忆（环境/偏好/修复）与历史回溯摘要 |
| `toolchain` | `toolchain/*` | MinGW/Qt/Node/Python 检测、安装、清单校验 |
| `experts` / `roundtable` | `experts.rs` / `roundtable.rs` | 内建专家库（16 专家 / 3 团队）与圆桌多专家讨论 |
| `agent_schedule` | `agent_schedule.rs` | 自动任务调度（持久化、定时/间隔触发、历史备注） |
| `office_kit` / `pdf_kit` / `poster_kit` | 同名 `.rs` | docx/xlsx/pptx 读写、PDF 文本抽取、海报导出 PDF |
| `exe_analysis` / `commands/exe_plugin.rs` | — | exe/快捷方式路径识别、插件化接入、LOLBins 拦截 |
| `model_stats` | `model_stats.rs` | 模型调用次数/耗时/Token/金额统计 |
| `reports` | `reports.rs` | 联邦自进化上报与下行应用 |
| `publish` / `gitee_tokens` | — | Gitee Release 发布与令牌管理 |
| `bootstrap` | `bootstrap.rs` | 源码自举配置、补丁应用、回滚 |
| `crash_diag` | `crash_diag.rs` | 崩溃诊断 |
| `clipboard_watch` | `clipboard_watch.rs` | 按需读取剪贴板代码 |
| `web_sites` / `web_acquire` | — | 网页 AI 站点适配器清单；10 个开源采集引擎的统一探测与路由 |
| `ext_env` / `qt` | — | 扩展环境变量、Qt 环境 |
| `updater_manifest` | `updater_manifest.rs` | 自动更新清单生成与 Gitee 写入 |
| `anthropic` | `anthropic.rs` | Anthropic / Claude 协议适配 |
| `personality` | `personality.rs` | 人物性格/语气配置 |
| `kid_games` | `kid_games.rs` | 儿童模式内置小游戏后端 |

## 2. 全局状态

`lib.rs:38-47`：

```rust
pub struct AppState {
    pub manifest: Manifest,                        // 内置工具链清单
    pub adapters: web_sites::Adapters,             // 网页 AI 站点适配器
    pub installs: Mutex<HashMap<String, Arc<AtomicBool>>>, // 安装任务取消标志
    pub builds: Mutex<HashMap<String, Arc<AtomicBool>>>,   // 构建任务取消标志
    pub build_output: builder::yield_io::BuildOutputStore, // 构建输出环形缓存
}
```

另有 `commands::orchestrator::OrchestratorState` 管理主脑会话与 ask_user 通道；`gateway` 内部用 `OnceLock` 保存动态 token、真实端口、健康池、限流账本、WS 共享状态。

## 3. IPC 命令层

### 3.1 注册

全部命令在 `lib.rs` 的 `tauri::generate_handler!` 中注册，共 **444 个** handler（Rust 源文件 178 个）；前端统一经 `app/src/api/` 封装调用。按领域分组：

| 分组 | 代表命令 |
|---|---|
| 项目 / 文件 | `pick_project_dir`、`create_auto_project`、`write_code`、`read_project_files`、`read_project_sources`、`list_snapshots`、`rollback_snapshot` |
| 构建 / 产物 | `start_build`、`prepare_project_src`、`cancel_build`、`get_build_output`、`list_artifacts`、`set_project_product`、`run_artifact`、`delete_artifact`、`run_exe_probe`、`run_test_cases` |
| 预览 / 打开 | `preview_local_file`、`open_local_path`、`reveal_local_path` |
| 模型 / 大脑 | `get_brain_config`、`save_brain_config`、`chat_with_tools`、`dev_chat_with_tools`、`generate_via_api`、`route_prompt`、`route_intent`、`free_pool_intent`、`review_code`、`generate_test_cases`、`test_brain_connection`、`fetch_gateway_models` |
| 网页 RPA / 采集 | `mount_web_chat`、`set_web_chat_bounds`、`set_web_chat_visible`、`send_web_prompt`、`set_web_takeover`、`release_web_submit_hold`、`extract_web_dom`、`exec_webview_script`、`inject_real_paste`、`force_extract_web_code`、`spawn_rpa_probe`、`web_acquire`、`web_capabilities` |
| 网关 | `gateway_upstreams_get/save`、`gateway_external_key_get/rotate`、`proxy_gateway_get`、`gateway_provider_health`、`remote_access_get/set` |
| L6 循环内核 | `kernel_limits`、`kernel_set_enabled`、`kernel_ledger_recent`、`kernel_ledger_summary`（近 24h 汇总） |
| 免费算力巡航（V9.0） | `cruise_status`、`cruise_scan_now`、`cruise_probe`、`cruise_events`、`cruise_claim`、`cruise_claim_report` |
| 自动任务（V9.3） | `schedule_list/add/update/remove/toggle/run_now/logs/remark` |
| 办公室 / 圆桌 / 专家（V9.2–9.3） | `office_*`、`roundtable_*`、`experts_*`、`employee_*` |
| 文档 / 图像工具箱（V9.1–9.2） | `office_read`、`office_write`、`pdf_extract_text`、`poster_export_pdf` |
| exe 插件（V9.3） | `exe_to_plugin`、`inspect_exe_plugin`、`list_exe_plugins` |
| 插件 / 技能 | `get_plugins`、`install_plugin_zip`、`exe_to_plugin`、`web_to_plugin`、`api_to_plugin`、`scavenge_skill`、`dsh_market_*`、`mcp_preset_*` |
| 桌面自动化 | `computer_click`、`computer_type_text`、`computer_key_press`、`computer_key_chord`、`computer_foreground_window`、`computer_clipboard_write`、`desktop_snapshot`、`desktop_find`、`desktop_click_ref`、`desktop_type_ref` |
| 环境 / 工具链 | `get_toolchain_status`、`install_toolchain`、`get_env_health`、`fix_all_env`、`install_missing_env` |
| 生态 | `welfare_*`、`cruise_*`（V9.0 巡航）、`publish_release`、`report_issue`、`bootstrap_*`、`memory_*` |
| 手机 / 多端 | `remote_probe`、`remote_tunnel_start/stop/status`、`build_mobile_apk`、`adb_*` |

### 3.2 命令约定

- 参数使用 `camelCase`（`#[serde(rename_all = "camelCase")]`），前端 `invoke("cmd", { someArg })` 直接对应。
- 返回 `Result<T, AppError>`，错误固定 `{ code, message, detail? }`。
- 长任务（安装/构建）返回任务 ID，进度通过事件推送。

## 4. 错误与事件契约

### 4.1 错误

`error.rs`：

```rust
pub struct AppError { code: &'static str, message: String, detail: Option<String> }
```

常用错误码：

| 错误码 | 含义 |
|---|---|
| `PROJECT_NOT_FOUND` / `PROJECT_NOT_SELECTED` / `PROJECT_PATH_INVALID` | 项目目录问题 |
| `PROJECT_NO_SOURCE` | 空目录 / 缺少对应语言源码，拒绝调用编译器 |
| `BUILD_SPAWN_FAILED` / `BUILD_TIMEOUT` / `BUILD_CANCELED` / `BUILD_NO_OUTPUT` | 构建失败 |
| `SECURITY_DENIED` / `SECURITY_TIMEOUT` / `SECURITY_BAD_TOKEN` | 审批门拒绝 / 超时 / Token 错误 |
| `PLUGIN_CONTRACT_UNSAFE` / `PLUGIN_BUSY` / `PLUGIN_RPC_TIMEOUT` | 插件契约与运行时 |
| `TOOL_NOT_FOUND` / `TOOL_DENIED` / `BAD_ARGS` | 工具循环侧错误 |

### 4.2 事件

`events.rs`：

| 事件名 | 载荷 | 用途 |
|---|---|---|
| `build://log` | `{ buildId, stream, line, ts }` | 构建日志（100ms / 20 行攒批） |
| `build://done` | `BuildDone` | 构建完成（成功或失败） |
| `toolchain://{event}` | `{ id, ... }` | 工具链安装进度 |
| `security://approval` | `{ op_id, kind, desc, token }` | 键鼠/剪贴板审批请求 |
| `tray-toast` | `string` | 关闭窗口被拦截时的托盘提示 |
| `plugin://stream` / `plugin://trace` | 插件流式 / 轨迹 | 插件调用与执行轨迹 |
| `engine-limited` | 站点限流 | 网页 AI 限流熔断 |

## 5. 构建流水线

### 5.1 `start_build`

`commands/build.rs:491-698`：

1. 校验 `type` ∈ `cpp17 / python / html_apk / web_exe`；
2. `security::validate_project_root(root)` 校验根目录；
3. `output_dir` 必须是项目根内绝对路径，默认 `root/dist`；
4. `buildId` 由前端生成并校验字符集，拒绝脏值；
5. **磁盘源码纠正构建类型**：
   - 声明 `cpp17` 但只有 `.py` → 改走 Python；
   - 声明 `cpp17` 但只有 `.html` → 改走 `web_exe`；
   - 声明 `cpp17` 且无 C/C++ → `PROJECT_NO_SOURCE`；
   - 声明 `web_exe/html_apk` 但只有 C/C++ → 改走 `cpp17`；
6. 注册取消标志到 `AppState.builds`；
7. `spawn` 调用对应 builder；
8. 成功：写 `<产物>.wte-meta.json`（`mode` + 展示名）→ `emit_build("done")`；
9. 失败：`emit_build("done", { ok:false, code, error })`，清理取消标志。

### 5.2 四个 builder

| Builder | 输入 | 关键命令 | 产物 |
|---|---|---|---|
| `Cpp17Builder` | `src/**/*.{cpp,cc,cxx,c}` + `assets/` | `g++ -std=c++17 -O2 -static -static-libgcc -static-libstdc++ -I src ... -o <exe>`；`windres` 注入图标/版本资源 | `dist/<product>.exe` |
| `PythonBuilder` | `src/main.py` | 缺失 PyInstaller 自动 `pip install pyinstaller`；`python -m PyInstaller --onefile` | `dist/<product>.exe` |
| `WebExeBuilder` | `src/index.html` 或 `source_html_path` | 读取 HTML → 生成 RC（`APP_HTML` / `APP_META` / `APP_ASSETS`）→ `windres` → `g++` 编译 WebView2 壳 | `dist/<product>.exe` |
| `ApkBuilder` | H5 资源 + 内置 WebView 壳 | 释放模板 → 打包 → 签名（`apk_sign.rs`） | `app.apk` |

Cpp17 关键设计：
- 不自动生成占位 `main()`，空目录直接拒绝（`cpp17.rs:237`）；
- 自动 `windres` 注入图标，失败不阻断；
- 编译参数污染拦截：`.lib` / `LICENSES` 等非源码不得进入 g++ 命令行（`cpp17.rs:900-920`）；
- 链接错误自动补 `-l` 重试（`undefined reference` 前缀匹配）；
- stderr 完整旁路收集，失败时塞进 `BuildDone.error`，避免前端裁掉红字。

WebExe 关键设计：
- 构建目录放临时目录，避开中文项目路径对 `windres/g++` 的影响（`web_exe.rs:436`）；
- 内嵌 `APP_META` 前去掉 UTF-8 BOM，否则资源只写名字不写数据段（`web_exe.rs:509-518`）；
- 自动扫描 `index.html` 相对路径 `script`，把 `vendor/` 依赖打包成 `APP_ASSETS`，避免 echarts 等白屏。

### 5.3 产物命名

`builder/mod.rs`：

- `product_name(root)`（`22`）：`meta.product` → `meta.title`（剥离 `_YYYYMMDD_HHMM`）→ 物理目录名；
- `meta_display_name(root)`（`83`）：`meta.productTitle` → `meta.title`；
- `sanitize_file_name(raw)`（`134`）：剔除 Windows 非法字符，**剥离 `.exe/.dll/.apk/.bin`**，防 `snake.exe.exe`；
- `set_project_product`（`commands/build.rs:780-825`）：写入 `product` / `productTitle`；本轮未点名则移除旧值。

## 6. 项目与文件命令

`commands/project.rs`（223KB，75 个命令）是最大的命令文件：

| 命令 | 作用 |
|---|---|
| `pick_project_dir` | 选择目录 |
| `create_auto_project` | 自动建纯英文目录 `proj_{secs}`，中文需求写 `meta.title` |
| `create_rae_project` | 创建逆向工程（REA）项目 |
| `validate_cpp_project` | 校验 C++ 项目 |
| `write_code` | 落盘代码，按 `meta.product` 决定入口名（如 `src/snake.cpp`） |
| `read_project_files` / `read_project_sources_all` | 读取项目源码（带大小/类型过滤） |
| `analyze_project` | 项目分析（技术栈/入口/文件签名） |
| `save_code_history` / `list_code_history` / `restore_code_history` | 代码历史版本 |
| `list_snapshots` / `rollback_snapshot` / `clear_snapshots` | 构建检查点回滚 |
| `get_recent_projects` / `record_project_open` | 最近项目 |

`commands/fs.rs`：`preview_local_file` / `open_local_path` / `reveal_local_path`，用于聊天流路径胶囊、输入附件缩略图、产物悬停缩略图。

`commands/patch.rs`：`apply_search_replace`（容忍空格/缩进差异）、`rollback_self_patch`。

`workspace.rs`：工作区路径解析与安全边界。

## 7. 模型层 `brain.rs`（+ `brain/` 子模块）

> 2026-12-17 起 `brain.rs` 拆出两个子模块：`brain/free_pool.rs`（免费池通道、补全、配置派生）与 `brain/routing.rs`（自动择优、健康度评分、402 冻结、轮询环）。下表的行号是拆分前快照，函数名仍可全文检索定位。

关键常量（`brain.rs:16-34`；免费池通道常量已移入 `brain/free_pool.rs`）：

```rust
DEFAULT_BASE_URL = "http://127.0.0.1:8787/v1"
DEFAULT_MODEL = "auto"
LOCAL_PLACEHOLDER_KEY = "sk-not-needed"
FREE_POOL_MARKER = "free-pool"
MAX_TOKENS_GENERATION = 16384
```

| 函数 | 行 | 作用 |
|---|---|---|
| `load_config` / `save_config` | 348 / 471 | 读写 `brain.json`；V8.5 增加 `api_fallback` 与顶层字段同步 |
| `chat` | 957 | 非流式对话；V8.5 增加 `max_tokens.max(256)` 与 temperature 自适应重试 |
| `chat_stream` | 1139 | 流式对话 |
| `generate_code` | 1586 | 代码生成（C++ 兜底提示） |
| `refine_code` | 1681 | 碎片代码缝合 |
| `generate_dev_code` | 1775 | 开发者模式代码生成 |
| `brain_protocol_build` | 2052 | 主脑协议构建 |
| `squash_errors` | 701 | 编译错误压缩提炼 |
| `heal_selector` | 788 | 网页选择器自愈 |
| `route_prompt` / `route_intent` / `free_pool_intent` | 3374 / 3555 / 3727 | 意图路由（LLM 辅助） |
| `select_project_files` | 4141 | RAG 文件选择 |
| `review_code` | 4335 | 代码审查 |
| `generate_test_cases` | 4214 | AI 测试用例 |
| `chat_with_tools` / `chat_with_tools_dev` | 4517 / 4640 | 工具调用对话，按 `index` 归并分片 `tool_calls` |

V8.5 修复重点：
- `test_connection` 只传 8 token 会被推理模型截断，`chat()` 统一 `max_tokens.max(256)`；
- 部分国产模型只接受 `temperature=1.0`，先发 0.1，命中 400 温度错误自动用 1.0 重试；
- 手动配置模式下把 `api_fallback` 同步到顶层 `base_url/model/api_key/engine`，避免 `test_connection`、`squash_errors` 等仍走旧网关。

## 8. 主脑协议循环 `orchestrator.rs`

纯核心逻辑，不持有 `AppHandle`，编译与模型调用以闭包注入，便于单测。

- `BRAIN_PROTOCOL_SYSTEM`（`53`）：十种动作 JSON 协议；
- `DEFAULT_MAX_TURNS = 8`（`45`）：轮次上限；
- `run_loop`：解析动作 → 执行 → 写文件/补丁后自动编译 → 失败清洗 stderr 回灌；
- `Guardian`：连续 2 次同一编译错误熔断；`ReadGuard`：同目标连读 3 次熔断。

## 9. 安全体系

### 9.1 `security/mod.rs`

- `validate_project_root(root)`（`43-57`）：拒绝空路径、不存在、非目录；规范化 Windows 长路径；
- `normalize_abs`：绝对路径归一；
- `is_skipped_dir`：跳过 `node_modules` / `target` / `.git` 等。

### 9.2 `security/gate.rs`

- `request_approval()`（`91`）：注册 `PendingOp` → emit `security://approval` → 返回 oneshot receiver；
- `security_resolve()`（`138`）：校验 `op_id` + 一次性 Token（常量时间比较）→ 发送审批结果；
- `OP_TTL_SECS = 300`、`MAX_PENDING = 64`、`TOKEN_MIN_LEN = 16`；
- `is_guarded_kind()`（`187`）：`click_at` / `type_text` / `key_press` / `mouse_scroll` / `clipboard` / `drag` / `desktop_click_ref` / `desktop_type_ref` / `foreground_window`；
- `contract_check()`（`214`）：插件裸暴露键鼠方法且没有 `approval_gateway` + `*_approved` → `PLUGIN_CONTRACT_UNSAFE`。

### 9.3 桌面自动化

| 文件 | 能力 |
|---|---|
| `commands/computer_use.rs` | V8.5 SendInput 全链路：鼠标移动/点击/滚轮/拖拽、键盘输入、组合键、窗口前置、剪贴板写入；全部经审批门 |
| `commands/ui_tree.rs` | V8.3 UIA 语义快照（只读）、按 ref 查找、点击/输入（受保护） |
| `commands/ui_tree_win.rs` | Windows UIA 实现（`CUIAutomation`） |
| `commands/gui_probe.rs` | `PrintWindow` / `GetDIBits` 抓像素判定白屏黑屏 |
| `commands/os_tools.rs` | `os_move_file` / `os_delete_entry` / `os_open_app` |
| `commands/wte_engine.rs` | 网页抓取引擎 |
| `bin/wte_input.rs` | 独立键鼠输入工具 |
| `bin/wte_shot.rs` | 独立截图工具 |

## 10. 数据目录

`%APPDATA%/WebToExeLhm/`（`toolchain::manager::app_data_root()`）：

```
WebToExeLhm/
├─ brain.json              模型配置（不含明文 Key）
├─ providers.json          模型源列表
├─ secrets/                DPAPI 加密的 Key（gateway-key、插件 Key）
├─ envs.json               扩展环境变量
├─ env_memory.json         环境记忆
├─ env-index.json          依赖索引
├─ skills/                 技能（内置 + 外部）
├─ plugins/                插件（内置 + 用户）
├─ memory/                 长期记忆
├─ logs/                   brain.log / 构建日志
├─ gateway/                网关缓存
├─ cruise_stats.json       V9.0 巡航每日统计（跨天清零）
├─ discovered_pools.json   V9.0 雷达发现池（verified 才入模型池）
└─ mobile/                 手机端静态页资源
```

项目目录内：
```
<project>/
├─ src/                    源码
├─ assets/                 图标等资源
├─ dist/                   产物
├─ .wte/meta.json          项目元数据（title / product / productTitle）
├─ .wte-backup/<时间戳>/    清理前备份
└─ .pybuild/               Python 构建临时目录
```
