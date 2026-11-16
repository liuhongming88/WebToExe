# 05 · 插件、技能、网关与更新

## 1. 插件生态

### 1.1 插件契约

目录：`app/src-tauri/plugins/<plugin-id>/plugin.json`。

```json
{
  "id": "web-tool-toolknit",
  "name": "…",
  "version": "0.1.0",
  "type": "tool",
  "entry": "…",
  "runtime": "…",
  "methods": ["…"],
  "minHostVersion": "8.0.0"
}
```

完整契约见 `docs/plugin-contract.md`。

### 1.2 插件运行时（`plugin_runtime.rs`）

- 协议：**JSON-RPC 2.0 over stdio**，NDJSON 单行帧；
- 每次 `call_plugin_method` 拉起**新进程**：`spawn → handshake(5s) → 调用 → 杀进程`；
- 插件启动后必须先回 `handshake`，5s 无响应 → `load_failed`；
- 流式方法：增量帧 `params.delta` → `plugin://stream`，终态 `params.done` 或 `error`；
- 非流式：单帧 `result`；
- 同插件同一时刻仅一个请求，并发第二个直接 `PLUGIN_BUSY`；
- 增量间隔 >30s 或总时长 >600s → kill + `PLUGIN_RPC_TIMEOUT`；
- 进程崩溃（stdout 提前 EOF）→ `PLUGIN_RPC_INTERNAL`；
- 看门狗：内存 >200MB → kill + `PLUGIN_RESOURCE_EXCEEDED`；
- 安全：`entry` 必须是插件目录内相对路径；stderr 只收集，不进协议。

### 1.3 插件来源

| 来源 | 命令 | 说明 |
|---|---|---|
| ZIP 安装 | `install_plugin_zip` | 本地包 |
| URL 安装 | `install_plugin_from_url` | 远程包 |
| 网页转插件 | `web_to_plugin` | 网页能力封装 |
| EXE 转插件 | `exe_to_plugin` | 本机程序封装 |
| 自动发现 | `auto_discover_gateway` | 网关侧发现 |
| 本机扫描 | `search_local_exe` / `auto_install_exe` / `confirm_auto_install` | 多候选需用户确认 |
| API / MCP | `api_to_plugin` + DPAPI 密钥保险箱 | `api_key_set` / `api_key_clear` |
| 能力缺口 | `scavenge_skill` / `confirm_scavenge_skill` | GitHub 搜索 + 两阶段确认 |
| 组合技能 | `assemble_combo_skill` | 把成功步骤打包为可复用技能 |

### 1.4 插件管家

`commands/plugins.rs`（约 180KB）是插件域最大文件，负责安装、开关、调用、详情、卸载、发现、自动吞噬与 LOLBins 黑名单复验。

## 2. 技能系统（`skills.rs`）

- 位置：`%APPDATA%/WebToExeLhm/skills/*.md`；
- 首次启动写入内置技能（如 `cpp_console.md`、`cpp_gui.md`）；
- 文件名即技能 id；`language` 由文件名 / manifest 决定（python / cpp / html）；
- 技能内容会拼接到系统协议最前方，实现「不换代码、只换技能」；
- 支持导入 / 卸载 zip 技能包、Gitee 搜索与安装；
- 前端 `stores/skills.ts` 维护列表、当前技能、语言归一化。

## 3. 内嵌模型网关（`gateway/`）

### 3.1 定位

V6.2.0 起把外挂 Node 网关原生化：**不 spawn 子进程、不依赖 gateway.json**，由 Tauri 主程序在 tokio 后台线程拉起内嵌 axum HTTP Server。

- 默认端口 8787 起动态绑定（占用自增）；
- 绑定 `0.0.0.0`，局域网手机可访问；
- 契约对齐 `free-gateway.js v1.0.0`。

### 3.2 端点

| 端点 | 用途 |
|---|---|
| `GET /health` | 健康检查 |
| `GET /v1/models` | 模型列表 |
| `POST /v1/chat/completions` | OpenAI 兼容对话（SSE 流式） |
| `GET /v1/ws` | WebSocket 多端协同（配对 token） |
| `GET /v1/mobile/` | 手机遥控静态页 |

### 3.3 子模块

| 文件 | 职责 |
|---|---|
| `catalog.rs` | 模型目录 |
| `router.rs` | 模型路由 |
| `upstream.rs` | 上游请求 |
| `health.rs` | 健康探测 |
| `circuit.rs` | 熔断 |
| `quota.rs` | 配额 |
| `ratelimit.rs` | 限流 |
| `integrity.rs` | 完整性校验 |
| `market.rs` | 模型市场 / 免费池 |
| `ws.rs` | WebSocket 协同 |

### 3.4 前端接入

- 开发者模式：`api.devChatWithTools()` / `api.generateDevCode()`；
- 设置页：Base URL / Model / API Key；
- `proxy_gateway_get`：前端本地网关请求全走 Rust 代理，根治 `Failed to fetch`；
- 降级：主通道 → 备用 Provider → 内置免费池。

## 4. 长期记忆（`memory.rs`）

位置：`%APPDATA%/WebToExeLhm/memory/`。

| 文件 | 内容 |
|---|---|
| `env_memory.json` | 环境经验 |
| `user_prefs.json` | 用户偏好 |
| `error_fixes.json` | 踩坑修复 |

- 纯 JSON 数组，单库上限 `CAP = 500`；
- 写入按 key 去重并刷新时间戳（新的在前）；
- 不在 Rust 侧做「每周总结压缩」，由前端触发后整库回写。

## 5. 发布与自动更新

### 5.1 发布链路

```
npm run build（vue-tsc + vite）
 → tauri build
   ├─ beforeBundleCommand: node scripts/sign-self-before-bundle.mjs
   ├─ NSIS 安装包（currentUser / SimpChinese）
   └─ createUpdaterArtifacts: true
 → wte_sign（minisign/Ed25519）生成 .sig
 → updater/latest.json
 → Gitee Release
```

### 5.2 签名与校验

- `wte_sign.rs`：`minisign::sign` 写 `<exe>.sig`，输出公钥 keyid；
- `tauri.conf.json` 的 `plugins.updater.pubkey` 内嵌公钥；
- release 版启动最早期验签自身，被篡改即拒绝启动；
- `updater_manifest.rs`：从版本 / 说明 / 下载链接 / `.sig` 生成 Tauri 标准 `latest.json`。

### 5.3 更新端点

```
https://gitee.com/WebToExe/WebToExeLhm/raw/main/updater/latest.json
https://gitee.com/WebToExe/WebToExeLhm/raw/master/updater/latest.json
```

Windows 安装模式：`passive`。

## 6. Bootstrap（`bootstrap.rs`）

用于平台自身的引导补丁：

- `get/save_bootstrap_config`：配置；
- `bootstrap_read_files`：读取待改文件；
- `bootstrap_apply_patches` / `bootstrap_rollback`：应用 / 回滚；
- `bootstrap_ask_ai`：让模型生成补丁建议。

## 7. 报告与审计

| 模块 | 作用 |
|---|---|
| `reports.rs` | 运行报告聚合 |
| `builder/audit.rs` | 构建产物审计信息 |
| `exe_analysis.rs` | EXE 解析：Import Table / 版本资源 / 架构 |
| `commands::gui_probe` | 窗口像素探针（白屏 / 黑屏判定） |
| `commands::build::run_test_cases` | 测试用例执行 |
| `commands::build::run_exe_probe` | 产物启动探针 |

## 8. 统一算力池（v8.1 / v8.2）

内嵌网关在免费池基础上升级为「内置免费池 + 用户私有源」的统一算力池，两套 UI 数据同源、职责分离：

### 8.1 极客保险箱（配置面）

- 入口：全局设置 → 我的模型源（`GatewaySourcesPanel.vue`）；
- 私有源：DeepSeek / 智谱 / 硅基流动 / 任意 OpenAI 兼容中转站；
- **Key 安全**：私有 Key 用 Windows DPAPI 加密落盘（`%APPDATA%/WebToExeLhm/secrets/`），配置文件只存 `apiKeyRef` 引用，明文不进磁盘、不进日志、不进 UI；
- 保存即热重载：增删渠道后立即同步到模型池与调度列表，无需重启网关；
- 另提供外部 Agent 直连 Key（填进 Cursor / Cline 等 OpenAI SDK 复用本机网关）。

### 8.2 统一算力调度台（监控面）

- 入口：扩展中心「统一算力调度台」Tab；
- 区分系统内置免费节点与用户私有节点（私有节点专属发光标识）；
- 只展示节点名称、通断、延迟、成功率、频控水位等健康元数据，**绝不输出 endpoint / `apiKeyRef` / 明文 Key**；
- 齿轮按钮仅携带 `channel_id` 跳回极客保险箱完成修改。

### 8.3 路由与降级

```
请求（model = auto / fast 或指定模型）
 → 私有模型优先：按用户优先级与健康度挑私有节点
 → 私有侧 429 / 5xx / 连接失败 / 首字超时
 → 自动无缝接续内置免费池候选（OVH / Pollinations 等，超时 10s）
 → 跨渠道兜底，保证服务不中断
```

健康治理：熔断（成功缓存 6h / 失败指数退避封顶 1h）、每日配额（默认 100 次 / 10 万 token，超额 429 熔断）、CORS 白名单、动态 Token 鉴权（401）。
