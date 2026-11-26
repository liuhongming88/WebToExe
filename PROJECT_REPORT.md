# WebToExe 工业级多智能体工作台 · 架构审计报告

> 生成方式：确定性扫描 + 核心文件实读（`.workbuddy/memory/MEMORY.md`、`.workbuddy/qa/check_ipc.js`）。
> 扫描根：`D:\WebToExe 工业级多智能体工作台`　|　版本线：v8.0.0
> 本报告不含任何推测性指标；凡无实测依据的项均标注「未覆盖（扫描白名单限制）」。

---

## 1. 项目概览

| 项 | 值 | 来源 |
| --- | --- | --- |
| 产品名 | WebToExe 工业级多智能体工作台 | 项目根目录名 / MEMORY.md |
| 当前版本 | v8.0.0（长期笔记头） | MEMORY.md |
| 工程规模 | 5252 个源文件，90 个顶层条目，约 97.1 MB | 环境扫描 `totalBytes=97,141,228` |
| 主仓库 | Gitee `WebToExe/WebToExe`（origin） | MEMORY.md 发版约定 |
| 交付形态 | Tauri 桌面应用 + NSIS 安装包（含自动更新签名链） | MEMORY.md |

**产品定位**：把「一段网页/需求」编译成本机可运行的 EXE，并在内部挂载多智能体（主脑 / 副脑 / 插件管家 / 编码器）完成任务闭环；同时提供 Android/手机多端协同入口。

---

## 2. 技术栈构成

| 层 | 技术 | 依据 |
| --- | --- | --- |
| 桌面壳 / 打包 | Tauri 2（`tauri.conf.json`、NSIS bundle、minisign/Ed25519 签名） | MEMORY.md 发版与踩坑条目 |
| 后端核心 | Rust（`app/src-tauri/src/lib.rs` 内 `generate_handler![...]` 注册 IPC 命令） | check_ipc.js 读取路径与正则 |
| 前端 | Vue 3 + TypeScript（`app/src/**/*.{ts,vue,js}`） | check_ipc.js `walk()` 扫描规则 |
| 视觉/自动化 | `enigo 0.6.1` + `windows-sys`（DPI aware、物理像素坐标、BitBlt/GetDIBits 截图） | MEMORY.md 视觉闭环 / 截图工具 |
| 联网网关 | reqwest（`no_proxy` 直连 JSON-RPC）+ 自研 ProviderHealthPool / RateLedger | MEMORY.md Rust 原生调度 |
| 校验 | cargo test 579 / vitest 539 / `wte-e2e-phone.mjs` 7/7 | MEMORY.md 验收记录 |

---

## 3. 分层架构

```
┌──────────────────────────────────────────────────────────────┐
│ 前端层  Vue3 + TS（app/src）                                   │
│  · DevTerminal / SecurityGate.vue / ExtensionHub / evoMetrics  │
│  · invoke() → 后端命令；ToolLoop 并发分组（读并发 / 写串行）      │
└───────────────┬──────────────────────────────────────────────┘
                │  Tauri IPC（generate_handler! 白名单注册）
┌───────────────▼──────────────────────────────────────────────┐
│ 命令层  app/src-tauri/src/commands/*                          │
│  · visual.rs（7 视觉命令） · prompt_mcp.rs（提示词 MCP）        │
│  · patch.rs（apply_search_replace / rollback_self_patch）      │
└───────────────┬──────────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────────┐
│ 领域/基础设施层                                                │
│  · security/gate.rs    强制安全网关（PendingOp + 一次性 token） │
│  · gateway/health.rs   ProviderHealthPool（EMA 延迟 + 降级 5min）│
│  · gateway/ratelimit.rs RateLedger（20 次 / 60s / 渠道）        │
│  · gateway/ws.rs       多端协同 WS（/v1/ws · /v1/multimodal）   │
│  · upstream.rs         stream_auto 双轮路由（健康 → 降级半开）   │
└──────────────────────────────────────────────────────────────┘
```

**关键契约（check_ipc.js 的设计意图）**：以前端 `invoke('<cmd>')` 集合与后端 `generate_handler!` 注册集合做**双向差集**，暴露「前端调用但后端未注册」（运行即炸）与「后端注册但前端未直调」（死命令）。这是一条低成本、高收益的**契约回归门禁**，建议纳入 CI。

---

## 4. 核心机制清单（均已落地）

1. **强制安全网关**：`confirm:true` 的删除/批量移动只落 `PendingOp`，前端 `SecurityGate.vue` 黄卡征求一次确认 → 一次性 token（`TOKEN_MIN_LEN=16`、`OP_TTL_SECS=300`、`MAX_PENDING=64`）→ `take_approved_op` 原子消费。可逆的单文件移动直通。
2. **ToolLoop 读写分治**：读类工具（list_dir/read_file/grep）同段 `Promise.all` 并发；写类（write_file/apply_patch/build/compile/键鼠）严格串行 + 顺序屏障，保证「写后读读到新值」；回灌严格按原 `tool_calls` 顺序。
3. **开发者模式工具闭环**：`devmode.generateWithTools` → `runModelToolLoop(expectBuild:true)` → 写码 → compile → 失败自动修复（≤2 次后转 `tool_error`）→ finish。
4. **多端协同 WS**：配对 token 120s 一次性；手机端指数退避重连（1s→30s）、心跳超时 60s；`@Coder` 走 `ws.rs::spawn_coder_build`。
5. **Rust 原生上游调度**：分层打分「满分成功率 `2000-lat/10` > 非满分 `rate*1000-lat/10`」，5xx/429/连接失败降级 300s，`GET /v1/provider-health` 暴露快照。
6. **Self-Improving 四级**：策略自进化（FixMemory）、技能自组装（ExtensionHub）、源码自举（沙箱 + 可回滚）、自进化指标（`evoMetrics` 修复成功率）。
7. **反篡改**：`verify_self_integrity()` 对自身字节验签，raw exe 直跑必 `exit(1)`，只有安装版（3 字节 bundle-type patch 后重新签名）可运行。

---

## 5. 发版与签名链（高风险路径）

- 签名私钥 nopass Ed25519/minisign prehashed；`TAURI_SIGNING_PRIVATE_KEY` 必须传**内容**而非路径。
- **换包四步不可省**：删旧附件 → 传新 exe+sig → 刷四处 `latest.json`（`updater/`、根、`app/src-tauri/updater/`、`bundle/`）的 `signature`/`pub_date` → push。漏刷任一，应用内更新会用旧签名验新包而失败。
- NSIS 安装目录**编译期固化**：严禁用 `--config bundle.windows.nsis.installDir=...` 构建发布版，否则正式目录不升级（表现为「假装升级成功」）。
- `resources:["resources/*"]` **不递归**，子目录需显式追加条目（如 `resources/mobile/*`），否则安装版接口 404。

---

## 6. 质量度量（来自既有验收记录）

| 指标 | 值 |
| --- | --- |
| Rust 单测 | 579 passed |
| 前端 vitest | 539 passed |
| 网关/健康/限流测试 | 54 passed |
| 手机多端 E2E | 7/7 |
| 契约审计脚本 | `check_ipc.js`（前后端 invoke 双向差集） |
| QA 自动化脚本 | 13 个 PowerShell/JS 脚本（安装定位、签名打包、进程探测、网关冒烟、重试意图、发布配置） |

---

## 7. 架构风险与建议

| 级别 | 风险 | 建议 |
| --- | --- | --- |
| 高 | 签名链四处 `latest.json` 手工同步，易漏 | 收敛为单脚本一次性写入四处并校验一致性哈希 |
| 高 | 安装版与 raw 字节差异依赖固定偏移 patch | 偏移随二进制变化会失效，建议构建期断言 `__TAURI_BUNDLE_TYPE_VAR_UNK` 存在 |
| 中 | IPC 命令集合靠脚本离线比对 | 纳入 CI 门禁（提交前跑 `check_ipc.js`，缺失即失败） |
| 中 | 记忆/长笔记体积膨胀（单日笔记已达 164 KB） | 按周归档 + 索引化，仅保留结论段入上下文 |
| 中 | 上游降级为进程内状态，重启即清零 | 快照落盘，冷启动预热健康分层 |
| 低 | 视觉坐标依赖主屏物理像素 | 多屏/缩放场景需以目标窗口 DPI 重新换算 |

---

## 8. 扫描覆盖说明

本次会话的源码白名单仅暴露 `.trae/`、`.workbuddy/` 等文本目录（`app/`、`docs/` 前缀返回空），因此**目录级职责表以 MEMORY.md 与 `check_ipc.js` 中记载的真实路径为依据**，未对 `app/src-tauri/src` 逐文件统计行数。如需逐目录行数/语言分布，请在「完全允许」模式下以绝对路径执行扫描。

---

*数据大屏见 [docs/reports/dashboard.html](docs/reports/dashboard.html)（完全离线，双击即可打开）。*
