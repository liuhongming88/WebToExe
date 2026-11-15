# 05 · IPC 与事件契约

前后端通过 Tauri 2 的 `invoke`（请求-响应）与 `event`（单向推送）通信。本文是联调与改接口时的唯一契约说明。

## 1. 命名与序列化规则

| 规则 | 说明 |
| --- | --- |
| 命令名 | snake_case，如 `start_build`、`set_web_chat_bounds` |
| 参数名 | Rust 形参 `build_id`，前端传 `buildId`（Tauri 自动 camelCase） |
| 返回 | 成功 `T`，失败 `AppError { code, message, detail? }` |
| 事件名 | 域前缀 + `://` + 动作，如 `build://done`；网页/开发事件用连字符 |
| 时间戳 | `ts` 为毫秒 Unix 时间 |
| 可选字段 | 省略而非 `null` 的字段在 TS 类型中标记 `?` |
| 二进制 | 不通过 IPC 传大文件；只传路径，前端用 `convertFileSrc` 或系统打开 |

## 2. 核心命令契约

### 2.1 构建

| 命令 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| `start_build` | `root: string`、`type: "cpp17"\|"python"\|"html_apk"\|"web_exe"`、`outputDir?: string`、`buildId?: string` | `{ buildId, accepted }` | 异步启动；`outputDir` 必须在 root 内；`buildId` ≤64 且仅字母数字/-/_ |
| `cancel_build` | `buildId: string` | `{ ok: boolean }` | 置位取消标志，子进程由构建循环 kill |
| `get_build_output` | `buildId: string`、`offset: number` | `{ offset, lines[] }` | yield 增量拉取；无数据返回空数组 |
| `prepare_project_src` | `root: string`、`language: string` | `number`（清理文件数） | 清理异语言残留 |
| `syntax_check` | `root: string` | `{ ok, checked, errors[] }` | `checked=0` 视为放行 |
| `run_exe_probe` | `path: string`、`timeoutMs?: number`、`input?: string`、`deepProbe?: boolean` | `{ exitCode?, timedOut, stdout, stderr, durationMs, interactive, inputSent, instantExit, pid, pixels? }` | GUI 超时视为正常 |
| `run_test_cases` | `path: string`、`cases: {input,expected}[]`、`timeoutMs?: number` | `{ results[], passed, total, ok }` | 最多 10 条 |
| `list_artifacts` | `root: string` | `Artifact[]` | 扫描 `dist/` |
| `run_artifact` | `path: string` | `{ ok }` | 启动产物，不等待 |
| `delete_artifact` | `path: string` | `{ ok }` | 仅允许 dist 内 exe/apk |
| `save_output_as` | `path: string`、`targetDir?: string` | `{ path }` | 弹保存对话框 |

`BuildStart`：`{ buildId: string, accepted: boolean }`。

### 2.2 项目与代码

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `pick_project_dir` | 无 | `{ path: string \| null }` |
| `create_auto_project` | `name: string`、`baseDir?: string` | `{ root, name }`（重名自动加 `_2`…） |
| `validate_cpp_project` | `root: string` | `{ ok, entryFiles[], errors[] }` |
| `write_code` | `root: string`、`code: string`、`language?: string` | `WriteCodeResult` |
| `apply_search_replace` | `root: string`、`path: string`、`patchText: string` | `{ ok, newCode, applied, failures[] }` |
| `list_snapshots` | `root: string` | `Snapshot[]` |
| `rollback_snapshot` | `root: string`、`name: string` | `{ ok }` |
| `read_project_files` | `root: string` | `FileNode[]`（限深/限量） |
| `read_project_sources` | `root: string` | `{ files: {path, content}[] }` |
| `save_code_history` | `root: string`、`code: string`、`label?: string` | `HistoryMeta { id, label, ts, root, totalBytes, fileCount }` |
| `get_code_history` | `id: string` | `HistoryEntry { id, label, ts, root, files[], totalBytes }` |

`WriteCodeResult`：`{ entryPath, files[], backup?, fixes[], diff?, selfUpdate }`。

### 2.3 网页容器

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `get_web_sites` | 无 | `{ defaultSite, sites[] }` |
| `mount_web_chat` | `siteId?, x, y, width, height, themeMode?` | `{ ok, mounted, site? }` |
| `set_web_chat_bounds` | `x, y, width, height` | `{ ok, mounted }` |
| `set_web_chat_visible` | `visible: boolean` | `{ ok, mounted }` |
| `reload_web_chat` | 无 | `{ ok }` |
| `reinject_web_bridge` | 无 | `{ ok }` |
| `send_web_prompt` | `text: string` | `{ ok, injected }` |
| `send_web_brain_prompt` | `prompt: string`、`timeoutMs?: number` | `{ ok, text? }` |
| `clear_web_input` | 无 | `{ ok }` |
| `extract_web_dom` | 无 | `{ ok }`；DOM 通过 `web-ai-dom` 事件回传 |
| `force_extract_web_code` | 无 | `{ ok }` |
| `inject_real_paste` | `x, y, text` | `{ ok }` |
| `inject_real_enter` | `x, y` | `{ ok }` |
| `save_adapter_override` | `siteId, field, value` | `{ ok }` |

边界最小尺寸由 `MIN_W`/`MIN_H` 控制，过小返回 `WEB_CHAT_BOUNDS_INVALID`。

### 2.4 副脑

| 命令 | 参数 | 返回 | 失败策略 |
| --- | --- | --- | --- |
| `get_brain_config` | 无 | `BrainConfig` | 读文件失败返回默认值 |
| `save_brain_config` | `config: BrainConfig` | 规范化后的 `BrainConfig` | 校验 baseUrl/超时 |
| `squash_errors` | `raw: string` | `{ text, usedBrain, note? }` | 永不抛错，回退原文 |
| `generate_via_api` | `requirement: string` | `{ ok, code, model, kind, text?, note? }` | 可抛 `API_FALLBACK_*` |
| `chat_with_tools` | `messages[], tools[], maxTokens?` | `{ content, toolCalls, usedBrain }` | 可抛 `BRAIN_*` |
| `dev_generate_code` | `requirement, language, stage?` | `ApiGenerateOutcome { ok, code, model, kind }` | 流式 `dev-stream` |
| `review_code` | `code, error` | `{ advice, usedBrain, reviewer, note? }` | 永不抛错 |
| `route_prompt` | `requirement` | `{ siteId, prompt, reason }` | 本地兜底 |
| `route_intent` | `requirement, context?` | `{ intent, confidence }` | 本地关键词兜底 |
| `select_project_files` | `requirement, tree, candidates[]` | `{ files[] }` | 失败返回空 |
| `generate_test_cases` | `root, language` | `{ cases[], usedBrain }` | 失败返回空 |
| `test_brain_connection` | `config: BrainConfig` | `{ ok, latencyMs, model, error? }` | 返回错误而非抛 |
| `fetch_gateway_models` | `baseUrl, apiKey` | `{ ok, models[], note? }` | 接口不支持时温和提示 |
| `heal_selector` | `siteId, kind: "input"\|"reply", dom` | `{ selector }` | 失败返回空 |
| `get_model_stats` / `get_model_rank` | 无 | `ModelStats` / `RankEntry[]` | 只读 |
| `record_model_stat` | `model, event, latencyMs?` | `ModelStat` | 事件：`success/fixed/compile_fail/probe_fail/timeout` |
| `reset_model_stats` | 无 | `{ ok }` | 清空 |

### 2.5 环境与工具链

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `get_toolchain_status` | `id: string` | `ToolchainStatus { id, state, version?, installPath?, error? }` |
| `install_toolchain` | `id: string` | `{ accepted: boolean }` |
| `cancel_toolchain_install` | `id: string` | `{ ok }` |
| `uninstall_toolchain` | `id: string` | `{ ok }` |
| `get_qt_env` / `save_qt_env` | 无 / `{ path }` | `{ path, valid, version? }` |
| `get_ext_envs` / `save_ext_env` | 无 / `{ lib, path }` | `EnvEntry[]` |
| `install_missing_env` | `libName: string` | `{ ok, include?, lib? }`，进度走 `env://install-progress` |
| `pick_model_file` | `libName: string` | `{ path }` |
| `adb_check` | 无 | `{ adb, devices[] }` |
| `adb_install` | `path: string` | `{ ok }`，日志走 `adb://install-log` |
| `apk_ready` | 无 | `{ ready, reason? }` |

### 2.6 发布、更新、自举

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `get_publish_config` / `save_publish_config` | 无 / 配置对象 | 配置 |
| `publish_release` | `{ provider, repo, tag, files[] }` | `{ url }`，日志 `publish://log` |
| `get_bootstrap_config` / `save_bootstrap_config` | 无 / `{ sourceRoot }` | 配置 |
| `bootstrap_apply_patches` | `{ patches[] }` | `{ applied[], backupDir }` |
| `bootstrap_rollback` | `{ backupDir }` | `{ ok }` |
| `bootstrap_read_files` | `{ sourceRoot, paths[] }` | `{ files[] }` |
| `bootstrap_ask_ai` | `{ prompt, files }` | `{ patchText }` |
| `package_self` | `root?: string` | `{ ok, artifacts[] }`，日志 `package://log` |
| `apply_bootstrap_update` | `{ exePath }` | `{ ok }` |

### 2.7 应用与图标

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `get_app_info` | 无 | `{ version, platform }` |
| `set_app_runtime_icon` | `mode: "kid"\|"main"` | `{ ok }` |
| `clear_cache` | 无 | `{ ok, freedBytes }`（只清 cache，不动工具链） |
| `get_storage_usage` | 无 | `{ root, cacheBytes, toolchainBytes }` |
| `open_log_dir` | 无 | `{ ok }` |
| `append_history_log` | `{ line }` | `{ ok }` |
| `pick_app_icon` | `root` | `{ icoPath, sizes[] } \| null` |
| `pick_app_splash` | `root` | `{ pngPath } \| null` |
| `open_url` | `url` | `{ ok }`（仅 http/https） |
| `analyze_exe` | `path` | PE 分析结果 |
| `fetch_url_text` | `url` | `{ title, text }` |

完整 120 个命令的清单见 [03-后端模块与关键代码 §2](03-后端模块与关键代码.md#2-命令层一览)。

## 3. 事件契约

### 3.1 构建与工具链

| 事件 | payload | 频率/备注 |
| --- | --- | --- |
| `build://log` | `{ buildId, stream: "stdout"\|"stderr", line, ts }` | 100ms 或 20 行合并 |
| `build://progress` | `{ buildId, stage, message? }` | stage 见下 |
| `build://done` | `BuildDone` | 每个 buildId 恰好一次 |
| `toolchain://progress` | `{ id, stage, percent?, message?, downloadedBytes?, totalBytes? }` | 下载/解压进度 |
| `toolchain://done` | `{ id, ok, state, error? }` | 每任务一次 |

`stage` 取值：`validating`、`checking_toolchain`、`installing_toolchain`、`compiling`、`collecting`、`done`、`failed`。

`BuildDone` 关键字段：

```ts
{
  buildId: string; ok: boolean;
  outputPath?: string; exitCode?: number;
  code?: string;            // BUILD_CANCELED / BUILD_TIMEOUT / PROJECT_NO_SOURCE ...
  error?: string;           // 失败时为完整 stderr 摘要
  durationMs: number; gui?: boolean;
  terminalReason?: "exit" | "cancelled";
  auditDir?: string;
}
```

### 3.2 网页 AI（桥接 → 主界面）

| 事件 | payload | 用途 |
| --- | --- | --- |
| `web-ai-status` | `{ stage, message?, ts, seq? }` | `ready` / `sent` / `captured` / `input-missing` / `bridge-missing` / `capture-empty` |
| `web-ai-code` | `{ code, bytes, source, afterPrompt, seq?, ts }` | 自动抓取的完整代码块 |
| `web-ai-reply` | `{ text, ts, seq? }` | 完整回复文本；同 seq 为更新 |
| `web-ai-partial` | `{ code, bytes, seq?, lang?, reason?, ts }` | 流式中断抢救，**绝不可编译** |
| `web-ai-manual-code` | `{ code, bytes, source, seq?, ts }` | 用户点"复制"，不自动编译 |
| `web-ai-user-prompt` | `{ text, ts, seq? }` | 用户手动提问，平台同步轮次 |
| `web-ai-realpaste` | `{ text, x?, y?, seq?, ts? }` | JS 注入失败，请求 OS 级粘贴 |
| `web-ai-realenter` | `{ seq?, ts? }` | 请求 OS 级回车发送 |
| `web-ai-reject` | `{ status: "sent"\|"blocked", reason?, ts, seq? }` | 自动打回结果 |
| `web-ai-brain-reply` | `{ ok, text?, reason? }` | 副脑 RPA 回复 |
| `web-ai-dom` | `{ dom: string }` | 精简 DOM，自愈用 |

**过滤规则（前端必须遵守）**：

1. `afterPrompt === true` 且 `seq === 当前 seq` 才接受自动代码。
2. `web-ai-reply` 同 `seq` 视为全文更新，覆盖而非追加。
3. `web-ai-partial` 只存入 `partialAnchor`，不进入 `applyCode`。
4. 缺失 `seq` 的代码只接受手动复制通道。

### 3.3 开发者模式（Rust → 前端）

| 事件 | payload | 说明 |
| --- | --- | --- |
| `dev-stream` | `{ text }` | SSE token 增量 |
| `dev-fallback` | `{ label? }` | 主通道失败，已切备用 |
| `dev-warn` | `{ text }` | 断流/重试等黄色警告 |

### 3.4 环境、发布与系统

| 事件 | payload |
| --- | --- |
| `missing_env_detected` | `{ libName, sizeMB?, source?, sourceUrl?, kind?: "lib"\|"model", message?, degradable?, buildId? }` |
| `env://install-progress` | `{ libName, percent?, downloadedBytes?, totalBytes?, stage?, message?, failed? }` |
| `adb://install-log` | `{ stream, line }` |
| `publish://log` | `{ line }` |
| `package://log` | `{ stream: "info"\|"stdout"\|"stderr", line, ts }` |
| `tray-toast` | `{ text, level? }` |

### 3.5 事件时序

```text
构建：
  build://progress(compiling)
  build://log × N          （批量，可能乱序于 progress）
  build://done             （终态，必达）

网页抓码：
  web-ai-status(sent, seq=3)
  web-ai-reply(seq=3, 流式全文更新)
  web-ai-code(afterPrompt=true, seq=3)
  → agent.applyCode → ingest.apply → build.start

自动打回：
  web-ai-reject(sent, seq=4)
  web-ai-status(sent, seq=4)
  web-ai-code(seq=4, ...)
```

## 4. 错误模型

### 4.1 结构

```json
{ "code": "MISSING_QT_ENV", "message": "未配置 Qt 环境", "detail": "请先在设置中选择 Qt 的 bin 目录" }
```

- `code`：稳定字符串，前端用它分支（**不要匹配 message**）。
- `message`：面向用户的大白话。
- `detail`：诊断细节，仅在"查看详情"展开，可能含路径，不含 Token。

### 4.2 前端处理规范

```ts
try {
  await invoke("start_build", { root, type, buildId });
} catch (e) {
  const code = (e as any)?.code;
  if (code === "BUILD_CANCELED") return;       // 取消不算错误
  toast.error((e as any)?.message ?? "构建启动失败");
}
```

- 可恢复错误（`MISSING_QT_ENV`、`MISSING_EXT_ENV`）应弹配置向导，而不是 toast。
- `BUILD_CANCELED` 是正常终态，不弹错误。
- 副脑相关命令多数"永不抛错"，通过 `usedBrain=false`/`ok=false` 表达失败。

### 4.3 错误码分类

见 [03 §14](03-后端模块与关键代码.md#14-错误码)。联调时优先按前缀判断域：

`PROJECT_*` / `WRITE_*` / `BUILD_*` / `TOOLCHAIN_*` / `BRAIN_*` / `API_FALLBACK_*` / `SKILL_*` / `PUBLISH_*` / `UPDATE_*` / `DEP_*` / `ENV_*` / `ADB_*` / `WEB_*` / `PROBE_*` / `ARTIFACT_*`。

## 5. 并发与幂等

| 场景 | 契约 |
| --- | --- |
| 重复 `install_toolchain` | 返回 `{ accepted: false }`，不报错 |
| 重复 `start_build` 同 buildId | 后端拒绝（ID 冲突） |
| 重复 `package_self` | `PACKAGE_BUSY` |
| `ingest.apply` 并发 | 前端 `applying` 互斥，后到请求排队 |
| 取消后事件 | 仍会收到 `build://done`，`code=BUILD_CANCELED` |
| 网页未挂载 | `send_web_prompt` 抛内部错误，前端应先 `mount` |

## 6. 兼容性规则

1. **只增不改**：事件 payload 新增字段可随意，删改字段必须同步升版本并更新 `events.ts`。
2. **命令参数新增用 `Option<T>`**，保证旧前端调用不炸。
3. **错误码不复用**：语义变化必须换新 code。
4. **事件名不复用**：新语义用新事件，避免旧监听器误处理。
5. **`BuildDone` 是唯一终态**：不得用 `build://log` 推断成功/失败。
6. **网页事件必须带 `seq`**（除 `dom`/`status` 的早期阶段）；新增抓码通道必须遵守 same-seq 覆盖规则。
