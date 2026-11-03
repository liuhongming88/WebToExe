# 05 · IPC 与事件契约

前后端唯一通信渠道：

- **Tauri 命令（invoke）**：请求-响应，用于触发动作；
- **Tauri 事件（emit/listen）**：单向推送，用于进度、日志、终态、网页桥接。

| 端 | 位置 |
|---|---|
| 命令注册 | `app/src-tauri/src/lib.rs` → `invoke_handler` |
| 命令实现 | `app/src-tauri/src/commands/` |
| 事件发射 | `app/src-tauri/src/events.rs`、`clipboard_watch.rs`、`scripts/web_ai_bridge.js` |
| 前端命令封装 | `app/src/api/invoke.ts` |
| 前端事件封装 | `app/src/api/events.ts` |

---

## 1. 命令清单（20 条）

> 参数名在前端按 camelCase 传递（Tauri 2 会把 Rust 的 `snake_case` 参数映射为 camelCase）。

### 1.1 项目（`commands/project.rs`）

| # | 命令 | 参数 | 返回 | 错误码 |
|---|---|---|---|---|
| 1 | `pick_project_dir` | — | `{ path: string \| null }` | — |
| 2 | `validate_cpp_project` | `root: string` | `{ ok, entry_files: string[], errors: string[] }` | `PROJECT_NOT_FOUND` / `PROJECT_PATH_INVALID` |
| 3 | `write_code` | `root: string, code: string` | `{ path, bytes, backup: string \| null }` | `WRITE_CODE_INVALID` / `WRITE_CODE_FAILED` / `PROJECT_*` |

`validate_cpp_project` 只要目录存在且是目录就返回 `ok:true`；缺 `src/` 不算失败。`write_code` 固定写 `src/main.cpp`，旧文件先备份为 `main.cpp.bak`。

### 1.2 工具链（`commands/toolchain.rs`）

| # | 命令 | 参数 | 返回 | 错误码 |
|---|---|---|---|---|
| 4 | `get_toolchain_status` | `id: string` | `{ id, state, version?, installPath?, error? }` | 清单缺失时返回状态而非抛错 |
| 5 | `install_toolchain` | `id: string` | `{ accepted: boolean }` | — |
| 6 | `cancel_toolchain_install` | `id: string` | `{ ok: boolean }` | — |

`state` 取值：`unknown` / `checking` / `missing` / `installing` / `ready` / `error`。

### 1.3 构建（`commands/build.rs`）

| # | 命令 | 参数 | 返回 | 错误码 |
|---|---|---|---|---|
| 7 | `start_build` | `root: string, type: string, outputDir?: string, buildId?: string` | `{ buildId: string }` | `INTERNAL_ERROR`（类型/buildId 冲突）、`PROJECT_PATH_INVALID`（root/outputDir）、`PROJECT_NOT_FOUND` |
| 8 | `cancel_build` | `buildId: string` | `{ ok: boolean }` | — |
| 9 | `open_output_dir` | `path: string` | `{ ok: boolean }` | `PROJECT_PATH_INVALID` / `INTERNAL_ERROR` |
| 10 | `save_output_as` | `path: string` | `{ saved: boolean, path?: string }` | `SAVE_INPUT_INVALID` / `SAVE_FAILED` / `INTERNAL_ERROR` |
| 11 | `run_exe_probe` | `path: string, timeoutMs?: number` | `{ exitCode: number\|null, timedOut: boolean, stdout, stderr, durationMs }` | `PROBE_INVALID` / `BUILD_SPAWN_FAILED` / `INTERNAL_ERROR` |

`type` 目前只接受 `"cpp17"`。`outputDir` 必须是项目根内的绝对路径，默认 `<root>/dist`。

### 1.4 应用与网页子 Webview（`commands/app.rs`）

| # | 命令 | 参数 | 返回 | 错误码 |
|---|---|---|---|---|
| 12 | `get_app_info` | — | `{ version, platform }` | — |
| 13 | `clear_cache` | — | `{ ok, freedBytes }` | `INTERNAL_ERROR`（安装进行中） |
| 14 | `append_history_log` | `day: string, lines: string[]` | `{ ok }` | `INTERNAL_ERROR` |
| 15 | `open_log_dir` | — | `{ ok }` | `INTERNAL_ERROR` |
| 16 | `get_web_sites` | — | `{ defaultSite, sites: WebSiteInfo[] }` | `WEB_SITES_INVALID`（内嵌配置无效，启动期已 panic） |
| 17 | `mount_web_chat` | `siteId?: string, x, y, width, height: number` | `{ ok, existed, siteId, url }` | `WEB_CHAT_BOUNDS_INVALID` / `WEB_SITES_INVALID` / `INTERNAL_ERROR` |
| 18 | `set_web_chat_bounds` | `x, y, width, height: number` | `{ ok, mounted }` | `WEB_CHAT_BOUNDS_INVALID` / `INTERNAL_ERROR` |
| 19 | `set_web_chat_visible` | `visible: boolean` | `{ ok, mounted, visible?: boolean }` | `INTERNAL_ERROR` |
| 20 | `send_web_prompt` | `text: string` | `{ ok, mode: "direct"\|"file", chars, parts?, file? }` | `INTERNAL_ERROR`（子 Webview 未创建） |

`get_web_sites` 只返回站点元信息（`id` / `name` / `category` / `description` / `url` / `hosts`），不暴露 DOM 选择器。`mount_web_chat` 省略 `siteId` 时使用 `adapters.json` 的 `defaultSite`：首次用 `Window::add_child` 创建子 Webview；已存在且当前域名属于目标站点时只更新矩形并显示，跨站点则导航。矩形小于 240×200 或坐标非法返回 `WEB_CHAT_BOUNDS_INVALID`。`set_web_chat_bounds` 只更新矩形、不改变显隐，未创建时返回 `{ ok: true, mounted: false }`。

---

## 2. 事件清单（9 个）

### 2.1 工具链事件

| 事件 | 触发 | payload |
|---|---|---|
| `toolchain://progress` | 下载/校验/解压/挂载各阶段、下载分块 | `{ id, stage, percent?, downloadedBytes?, totalBytes?, message? }` |
| `toolchain://done` | 安装结束（成功/取消/失败） | `{ id, ok, state: "ready"\|"missing"\|"error", error? }` |

`stage` 取值：`downloading`、`verifying`、`extracting`、`validating`、`moving`。

### 2.2 构建事件

| 事件 | 触发 | payload |
|---|---|---|
| `build://progress` | 阶段切换 | `{ buildId, stage, message }` |
| `build://log` | 编译 stdout/stderr 每一行 | `{ buildId, stream: "stdout"\|"stderr", line, ts }` |
| `build://done` | 构建结束 | 成功：`{ buildId, ok:true, outputPath, exitCode, durationMs }`；失败：`{ buildId, ok:false, exitCode, error, durationMs }`；异常：额外带 `code`（如 `BUILD_CANCELED` / `BUILD_TIMEOUT` / `PROJECT_NO_SOURCE`） |

`stage` 取值：`validating`、`checking_toolchain`、`installing_toolchain`、`compiling`、`collecting`。

> 成功时 `BuildDone` 结构本身没有 `code` 字段；只有 `start_build` 的异常分支手动注入 `code`。前端 `BuildDone.code` 为可选。

### 2.3 剪贴板事件

| 事件 | 触发 | payload |
|---|---|---|
| `clipboard://code` | 后端轮询检测到 C++ 代码且与上次不同 | `{ code, bytes, source: "clipboard" }` |

### 2.4 网页桥接事件（来自 `web-chat` 子 Webview）

| 事件 | 触发 | payload |
|---|---|---|
| `web-ai-code` | 输出静默且括号配平后提取到新代码 | `{ code, bytes, source: "webview", afterPrompt, seq?, ts }` |
| `web-ai-status` | 桥接生命周期/发送诊断 | `{ stage, message?, ts, seq? }` |
| `web-ai-user-prompt` | 用户在网页主输入框手动提问 | `{ text, ts, seq? }` |

`web-ai-status.stage` 常见值：`boot`、`ready`、`user-prompt`、`captured`、`login-ok`、`login-required`、`filled`、`fill-mismatch`、`click-send`、`press-enter`、`sent`、`send-failed`、`input-missing`、`waiting-input`、`generation-done`。

---

## 3. 错误码全集

### 3.1 `error.rs` 内置（13）

| code | 触发场景 |
|---|---|
| `PROJECT_NOT_FOUND` | 项目目录不存在 |
| `PROJECT_NO_SOURCE` | `src/` 下没有 `.cpp/.cc/.cxx` |
| `PROJECT_PATH_INVALID` | 路径非法/越界/输出目录不在项目内/目录不存在 |
| `TOOLCHAIN_MANIFEST_INVALID` | 清单解析失败或校验不通过 |
| `TOOLCHAIN_DOWNLOAD_FAILED` | 网络错误、HTTP 非 2xx、30s 无数据、写盘失败 |
| `TOOLCHAIN_CHECKSUM_MISMATCH` | SHA-256 与清单不一致（文件已删除） |
| `TOOLCHAIN_EXTRACT_FAILED` | 7z 解压、目录提升、rename 挂载失败 |
| `TOOLCHAIN_REQUIRED_FILE_MISSING` | `requiredFiles` 缺失，或 `gpp_path` 时工具链未 Ready |
| `BUILD_SPAWN_FAILED` | `g++.exe` / 产物 exe 启动失败 |
| `BUILD_TIMEOUT` | 编译超过 300s |
| `BUILD_CANCELED` | 用户取消（安装或构建） |
| `BUILD_NO_OUTPUT` | 预留，当前未调用 |
| `INTERNAL_ERROR` | 兜底内部错误（也用于类型不支持、buildId 冲突、子 Webview 未创建等） |

### 3.2 命令/模块内联（7）

| code | 场景 |
|---|---|
| `WRITE_CODE_INVALID` | 代码为空 / 超过 1MiB |
| `WRITE_CODE_FAILED` | 创建 src、备份、写入失败 |
| `SAVE_INPUT_INVALID` | 另存为的源产物不存在 |
| `SAVE_FAILED` | 复制到目标失败 |
| `PROBE_INVALID` | 探针路径不是文件 / 不是 `.exe` |
| `WEB_CHAT_BOUNDS_INVALID` | 子 Webview 矩形小于 240×200 或坐标非法 |
| `WEB_SITES_INVALID` | 内嵌 `adapters.json` 解析/校验失败，或传入未知站点 id |

### 3.3 前端使用方式

```ts
const x = e as AppErrorPayload;
if (x && x.message) return x.message;   // 展示 message
```

构建终态**不匹配错误文案**，只看 `build://done.code`（`BUILD_CANCELED`）与 `ok`。

---

## 4. 字段命名规则

| 位置 | 规则 | 示例 |
|---|---|---|
| Rust struct → JSON | 显式 `#[serde(rename_all = "camelCase")]` | `installPath`、`buildId`、`outputPath`、`durationMs` |
| 例外 | `ValidateResult` 未加 rename | 返回 `entry_files`，前端也按 `entry_files` 读取 |
| `InstalledDb`（仅内部） | 保持 snake_case | `install_dir`、`installed_at`，不经 IPC |
| 命令参数 | Tauri 自动 camelCase 映射 | 前端传 `outputDir` 对应 Rust `output_dir` |
| 事件 payload | `emit_toolchain` 注入 `id`；`emit_build` 注入 `buildId` | 前端按 ID 过滤 |

> 历史教训：`ToolchainStatus` 曾漏加 camelCase，导致前端 `installPath` 永远为空；新增跨 IPC 结构体时必须检查 rename 属性。

---

## 5. 时序图

### 5.1 首次构建自动安装工具链

```
前端 toolchain.install / build.start
  │
  ├─ invoke install_toolchain { id } ─────────────► 注册取消标志，spawn 安装任务
  │                                                  │
  │  ◄── toolchain://progress {downloading,...} ─────┤ 下载（可取消）
  │  ◄── toolchain://progress {verifying,60} ────────┤ SHA-256
  │  ◄── toolchain://progress {extracting,70} ───────┤ 7z + 目录提升
  │  ◄── toolchain://progress {validating,85} ───────┤ requiredFiles
  │  ◄── toolchain://progress {moving,95} ───────────┤ rename + installed.json
  │  ◄── toolchain://done {ok:true,state:"ready"} ───┤
  │                                                  ▼ 从 installs 表移除
  └─ 前端 toolchain store 更新 chip；build 流水线继续
```

### 5.2 手动构建

```
ConsolePanel「开始构建」
  → build.start(root)
      buildId = randomUUID()（先写入 state）
      invoke start_build { root, type:"cpp17", buildId }
          ├─ 校验 root/outputDir/buildId
          ├─ builds.insert(buildId, cancel)
          └─ spawn Cpp17Builder::run
  ◄─ build://progress {stage}
  ◄─ build://log {stream,line,ts}   （多行）
  ◄─ build://done {ok/outputPath/...}
  → build.stage = done
  → ConsolePanel watch → runtime.probe(outputPath)
```

### 5.3 自动托管一轮

```
网页用户提问
  ◄─ web-ai-user-prompt {text, seq}
  agent.begin → mode=auto, phase=waiting
网页输出结束
  ◄─ web-ai-code {code, afterPrompt:true, seq}
  agent.onCode → ingest.apply
      → write_code → start_build
  ◄─ build://... → build.stage=done
  agent.onBuildStage → runtime.probe
      ├─ 通过 → finishSuccess
      └─ 失败 → beginCooldown(15~30s)
            → send_web_prompt(报错 + CODE_CONSTRAINTS)
            → 网页重写 → 下一轮 web-ai-code
```

### 5.4 子 Webview 挂载 / 更新矩形 / 显隐

```
RightPanel.onMounted
  → webchat.bindHost(#webview-container)   （ResizeObserver）
  → webchat.attach()
      → rect()：getBoundingClientRect → CSS 逻辑像素
      → invoke mount_web_chat {siteId, x, y, width, height}
          Rust：首次 Window::add_child（注入站点预置 + 桥接脚本）
                已存在：同站点只更新矩形 + show；跨站点 navigate
  → 400ms 后补一次 set_web_chat_bounds

右栏尺寸变化（窗口缩放 / 分栏拖动）
  → scheduleBounds(120ms) → invoke set_web_chat_bounds {x,y,w,h}
      Rust：LogicalPosition / LogicalSize 更新矩形（不改显隐）

打开「切换模型」弹窗
  → webchat.setOverlay(true) → invoke set_web_chat_visible {visible:false}
关闭弹窗
  → webchat.setOverlay(false) → invoke set_web_chat_visible {visible:true}

离开工作台（进入设置页）
  → webchat.detach() → set_web_chat_visible {visible:false}（页面状态保留）
```

---

## 6. 契约维护清单

新增命令时：

1. `commands/*.rs` 写 `#[tauri::command]`；
2. `lib.rs` 的 `generate_handler!` 注册；
3. `api/invoke.ts` 增加封装与返回类型；
4. 跨 IPC 结构体检查 `#[serde(rename_all = "camelCase")]`；
5. 文档本表同步更新。

新增事件时：

1. 后端用 `events::emit_*` 或 `app.emit`；
2. `api/events.ts` 增加 `onXxx` 与 payload 类型；
3. 在对应 store 的 `bind()` 中注册并做幂等守卫；
4. 文档本表同步更新。
