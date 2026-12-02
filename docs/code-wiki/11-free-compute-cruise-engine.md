# 11 免费算力巡航引擎（V9.0）

> 代码基线：`8.5.0`（V9.0 巡航引擎已提交）
> 核对时间：2026-11-22 · 核对方式：直接阅读源码 + `cargo check --lib` + `npm run build`
>
> 一句话定位：把分散的「免费池 / 官方活动 / 健康度」整合为一个**雷达发现、真实核实、用户接入、冷却切换**的统一引擎。活动页面回传的额度信息不等于网关可用余额，只有真实 BaseURL/Key 接入后才参与调度。

---

## 1. 四大机制与代码映射

| # | 机制 | 目标 | 核心实现 |
|---|---|---|---|
| 1 | 全网雷达扫描 | 定时搜 GitHub/Gitee 的免费 API 仓库，解析 README 的 BaseURL/Key，探活后入池 | `gateway/cruise.rs::run_radar_scan`、`spawn_cruise` |
| 2 | 网页领取回传 | 网页操作后回传额度信息；仅在暴露真实 BaseURL/Key 时合成 API 配置，普通回传不计为可用余额 | `commands/cruise.rs::cruise_claim` / `cruise_claim_report`、`gateway/cruise.rs::import_claimed_pool` |
| 3 | 防 402/429 巡航调度 | 失败分类 → 节点冷却 → 自动切换下一个健康节点，不把底层错误抛给用户 | `gateway/cruise.rs::classify`、`gateway/health.rs`、`gateway/upstream.rs::stream_auto` |
| 4 | 算力巡航面板 | 实时展示今日新池 / 页面回传额度信息 / 健康节点 / 事件流，并明确余额边界 | `components/hub/CruiseConsole.vue`、`stores/cruise.ts`、`ExtensionHub.vue` |

---

## 2. 代码地图

| 文件 | 职责 |
|---|---|
| `app/src-tauri/src/gateway/cruise.rs` | 引擎核心：失败分类、README 解析、事件环、每日统计、发现池、雷达扫描、复探、后台任务 |
| `app/src-tauri/src/commands/cruise.rs` | 命令层：状态 / 扫描 / 探活 / 事件 / 自动领取 / 领取回传 |
| `app/src-tauri/src/gateway/health.rs` | 节点健康度：短冷却 5 分钟、402 长冷却 30 分钟、响应体额度错误 |
| `app/src-tauri/src/gateway/upstream.rs` | 请求调度：`stream_auto` 失败自动换节点；首帧额度错误也换节点 |
| `app/src-tauri/src/gateway/catalog.rs` | 模型池：内置 seed + 用户渠道 + 巡航发现池（`priority=6` 兜底） |
| `app/src-tauri/src/lib.rs` | 注册 6 个巡航命令；网关启动后调用 `gateway::cruise::spawn_cruise()` |
| `app/src/stores/cruise.ts` | 前端状态：5s 轮询、扫描、探活、自动领取 |
| `app/src/components/hub/CruiseConsole.vue` | 算力巡航：指标卡、事件流、冷却节点、网页领取回传及余额边界提示 |
| `app/src/api/invoke.ts` | `cruiseStatus` / `cruiseScanNow` / `cruiseProbe` / `cruiseEvents` / `cruiseClaim` DTO |

---

## 3. 运行时总览

```
网关启动 (lib.rs setup)
  └─ gateway::cruise::spawn_cruise()
       ├─ 雷达协程：启动后 90s 首次 → 每 6h 一次 run_radar_scan()
       │    └─ GitHub/Gitee 搜索 free-api / llm-proxy
       │         → 拉 README → 解析 BaseURL/Key → GET /v1/models 探活
       │         → discovered_pools.json → catalog::reload_pool()
       └─ 复探协程：每 3min reprobe_cooled() 冷却中的发现池节点

请求链路 (gateway/router → upstream::stream_auto)
  ├─ 按 catalog::auto_candidates() 健康度/优先级选节点
  ├─ 失败：classify(status, body)
  │    ├─ 402 / 响应体额度错误 → 冷却 30min
  │    ├─ 429 / 408 / 5xx / 连接失败 → 冷却 5min
  │    └─ 400/401/403/404/422 → 不重试也不惩罚节点
  ├─ note_cooled + note_switchover → 事件环 + 每日统计
  └─ 全部失败 → note_exhausted → 友好提示（绝不透出底层 402/429）
```

---

## 4. 机制 #3：失败分类与冷却切换（已优先跑通）

### 4.1 失败分类器

`gateway/cruise.rs::FailureKind` 与 `classify(status: Option<u16>, body_or_msg: &str)`：

| 输入 | 分类 | 冷却 |
|---|---|---|
| `402` / 响应体出现 `insufficient_quota`、`余额不足`、`欠费` 等 | `Cooldown { long: true }` | 30 分钟 |
| `429` / `408` / `5xx` / 连接层失败（`None`） | `Cooldown { long: false }` | 5 分钟 |
| `400` / `401` / `403` / `404` / `422` | `NoRetry` | 不冷却（配置/请求问题） |
| 其他（如 409） | `Transient` | 只记失败，不强制冷却 |

设计意图：
- **欠费不会 5 分钟自愈** → 402 与响应体额度错误走 30 分钟长冷却，避免反复锤死同一节点；
- **坏请求不应惩罚好节点** → 4xx 配置类错误不冷却；
- **200 也可能是欠费** → 部分免费代理返回 200，但 SSE 首帧里塞 `insufficient_quota`；`looks_like_quota_error` 会在首帧检测并切节点。

### 4.2 健康度与冷却账本

`gateway/health.rs`：
- 常量 `DEGRADE_COOLDOWN = 5min`、`COOLDOWN_LONG = 30min`；
- `note_failure(key, status, latency, message)`：402/408 纳入触发；402 用长冷却；
- `note_quota_error(key, latency, err)`：HTTP 200 但 body 额度错误 → 长冷却；
- `note_success`：清除降级并恢复候选；
- `snapshot_all`：为控制台/调度台输出每节点状态。

### 4.3 请求级切换

`gateway/upstream.rs::stream_auto`：
1. 取 `catalog::auto_candidates()` 候选链；
2. 每个节点失败后 `circuit.record_failure` + `health.note_failure`；
3. 冷却类失败额外 `cruise::note_cooled` + `cruise::note_switchover`；
4. 首帧若是额度错误，`health.note_quota_error` + 长冷却 + `continue` 下一个；
5. 两轮候选全灭 → `cruise::note_exhausted`，返回统一友好文案，**不向上抛 402/429 原文**。

> 术语澄清：当前实现是**请求级顺序故障切换（failover）+ 全局共享健康池**，多个并发请求会各自按健康池挑选节点并共同把坏节点打入冷却；它不是把同一请求同时并发打到 N 个节点（hedged racing）。hedged racing 属于后续增强项，未在本版启用。

---

## 5. 机制 #1：全网雷达扫描

### 5.1 扫描流程

`gateway/cruise.rs::run_radar_scan`：

1. 关键词：`free-api`、`llm-proxy`、`free llm api`、`openai proxy free`；
2. GitHub Search API `api.github.com/search/repositories?q=...&sort=updated&per_page=6`；
3. Gitee Search API `gitee.com/api/v5/search/repositories?q=...&per_page=6`；
4. 每仓库抓 `README.md`（GitHub 另尝试 `README.en.md`）；
5. 纯函数解析：
   - `parse_endpoints`：显式 `base_url/api_base/endpoint` 声明，或含 `/v1` 的裸 URL；
   - `parse_api_key`：`api_key/sk/token/secret/bearer` 后接 16+ 位字符；
   - `normalize_chat_endpoint`：补成 `/v1/chat/completions`；
6. 端点指纹去重（忽略尾部 `/` 与 query）；
7. `probe_models`：`GET /v1/models`（8s 硬超时），200 且含 `data[0].id` 视为存活；
8. 落盘 `discovered_pools.json`；探活通过者 `verified=true`；
9. `stats.add_found/add_verified`；有新增验证节点 → `catalog::reload_pool()` 热重载入池；
10. `stats.mark_scan_done()` 记扫描时间。

### 5.2 调度节流

- 手动「立即扫描」有 5 分钟节流（`scan_eligible(false)`）。
- 控制台「强制扫描」传 `force=true` 绕过节流。
- 后台雷达：启动后 90 秒首次，之后每 6 小时；任何网络错误静默降级，不崩循环。

### 5.3 发现池入模型池

`gateway/catalog.rs::build_pool()` 在 builtin seed + 用户 upstream 之后追加 `discovered_model_entries()`：
- 只取 `verified=true`；
- `source = "discovered"`，`priority = 6`（内置免费池先试，发现池垫后，避免新池质量不稳影响主链路）；
- 每次发现池更新后调用 `reload_pool()` 原子换池，无需重启网关。

---

## 6. 机制 #2：自动领取与 API 配置合成

### 6.1 命令入口

`commands/cruise.rs::cruise_claim`：
- 必须已挂载网页 AI 子 Webview（`WEB_CHAT_LABEL = "web-chat"`）；
- 可选 `url`：先导航到领取页（硬等 3.8s）；
- 注入通用领取脚本：
  - 按 `selector_hint` 与文案正则（`领取 / 立即领取 / 免费领取 / claim / 薅羊毛`）找按钮并点击；
  - 2.2s 后扫描页面文本，提取 `X 元 / ¥X / credits X / quota X`；
  - **新增**：扫描 `sk-...` / `api_key/token` 与含 `/v1` 的 URL，一并回传；
  - 优先通过 `window.__TAURI__.core.invoke('cruise_claim_report')` 回传，失败则落 `window.__CRUISE_CLAIM_RESULT__`。

### 6.2 结果回传与自动合成

`commands/cruise.rs::cruise_claim_report`：
1. `yuan > 0` → `stats.add_claimed(yuan)`；
2. `clicked` 但没识别到额度 → `add_claimed(0.0)`（计成功，额度不加）；
3. 若回传 `base_url + api_key` → `gateway::cruise::import_claimed_pool`：
   - 归一化 `/v1/chat/completions`；
   - 指纹去重；
   - `GET /v1/models` 探活；
   - 通过则 `secret_save`（DPAPI）保存 Key，引用名 `disc-*`；
   - 写 `discovered_pools.json`（`verified=true`）；
   - `stats.add_found/add_verified` + `reload_pool()`；
   - 返回新节点 `disc-*` id（`imported` 字段）。

### 6.3 前端入口

`CruiseConsole.vue`：
- 启动时 `api.welfareLoad()` 拉取真实福利活动清单（不硬编码 URL）；
- 下拉选择平台 → 「一键自动领取」→ `store.claim(c.claimUrl, c.id)`；
- 文案明确提示「由主脑在网页 AI 窗口静默点击」，若页面暴露 Key 则自动合成配置。

安全边界：
- 控制台**绝不显示明文 Key**；
- 领取需要用户已在网页 AI 登录对应平台，无法绕过登录/实名；
- 领取脚本只在 Webview 内执行，不写系统剪贴板、不读本地文件。

---

## 7. 统计与事件账本

### 7.1 事件环

`CruiseLog`：容量 200 的环形缓冲，`recent(limit)` 返回最新在前。

事件 `kind`：
| kind | 含义 |
|---|---|
| `cooled` | 节点进入冷却 |
| `switched` | 自动切换（统计为主） |
| `found` | 雷达发现新池 / 扫描汇总 |
| `verified` | 探活通过并已入池 |
| `claimed` | 自动领取开始 / 成功 / 导入配置 |
| `probed` | 复探恢复 / 手动探活 |
| `exhausted` | 本轮免费池全部失败 |

### 7.2 每日统计

`CruiseStats` 字段：`date`、`pools_found`、`pools_verified`、`quota_claimed_yuan`、`switchovers`、`coolings`、`claims_attempted`、`claims_succeeded`、`last_scan_at`。

- 落盘 `%APPDATA%/WebToExeLhm/cruise_stats.json`（tmp + rename 原子写）；
- 跨天由 `rollover_if_needed()` 自动清零（`gateway::quota::today_key()`）；
- `add_claim_attempt` 在每次注入领取脚本时 +1，避免「尝试 0 / 成功 N」的假账。

### 7.3 发现池文件

`%APPDATA%/WebToExeLhm/discovered_pools.json`：
```json
{
  "version": 1,
  "discovered": [
    {
      "id": "disc-xxxxxxxxxx",
      "name": "模型 id",
      "endpoint": "https://example.com/v1/chat/completions",
      "models_url": "https://example.com/v1/models",
      "source": "discovered",
      "api_key_ref": "disc-xxxxxxxxxx",
      "found_at": "2026-11-22",
      "verified": true,
      "repo": "https://github.com/owner/repo"
    }
  ]
}
```

> 注：`api_key_ref` 是保险箱引用，不是明文 Key。

---

## 8. IPC 命令

| 命令 | 入参 | 返回 | 用途 |
|---|---|---|---|
| `cruise_status` | 无 | `engine_online` + `stats` + `healthy/degraded/total` + `discovered` + `events` | 控制台 5s 轮询 |
| `cruise_scan_now` | `force?` | `ok` / `rate_limited` / `report` | 手动触发雷达 |
| `cruise_probe` | `node?` | `recovered` | 单节点或全部冷却复探 |
| `cruise_events` | `limit?` | `events` | 事件流 |
| `cruise_claim` | `url?` / `selector_hint?` / `token_id?` | `ok` / `pending` / `hint` / `error` | 注入自动领取 |
| `cruise_claim_report` | `result` | `ok` / `recorded` / `imported` | 页面 JS 回传 |

注册位置：`app/src-tauri/src/lib.rs` 的 `invoke_handler!`（当前 IPC 注册总数 **283**，其中 `kernel_ledger_summary` 属于 L6，不计入巡航）。

---

## 9. 前端极客控制台

`ExtensionHub.vue` 新增 Tab：
- `id: "cruise"`，图标 🚀，标题「巡航引擎」，位于「Token 福利」旁边；
- 组件 `CruiseConsole.vue`。

界面结构：
1. 顶栏：引擎在线状态、上次扫描时间、立即扫描、强制扫描；
2. 三张指标卡：今日新池 / 自动领取额度 / 健康节点；
3. 自动领取条：福利平台下拉 + 一键自动领取；
4. 左栏事件流（最近 14 条，5s 刷新）；
5. 右栏冷却节点 + 单节点探活 / 一键复探；
6. 底部安全说明：402/429 不抛前端、Key 不出明文。

轮询策略：仅面板可见时 `startPolling()`，`onBeforeUnmount` 停表；不做常驻高频轮询。

---

## 10. 安全、合规与边界

1. **零新增依赖**：复用 `reqwest/tokio/serde/regex/uuid`。
2. **硬超时**：雷达客户端 10s，探活 8s。
3. **静默降级**：扫描/复探失败只记事件，不 panic。
4. **Key 安全**：DPAPI（Windows）加密落盘，配置只存引用，日志不写明文。
5. **不绕过登录**：自动领取必须用户已在网页 AI 登录；脚本只点页面按钮，不伪造认证。
6. **合规提醒**：第三方仓库的免费代理可能违反其服务条款或不稳定；本引擎只作文本级发现与探活，是否使用由用户自行判断。生产环境建议保留自有 Key 作为兜底。
7. **GitHub/Gitee 速率限制**：未配置 token 的 GitHub Search 有严格限额；Gitee 搜索 API 可能要求 token 或返回空。失败时静默跳过，6h 后再试。
8. **README 解析是启发式**：可能把文档示例地址/示例 Key 当真实配置；探活通过才入池，降低误收录。
9. **发现池优先级 6**：不会抢内置免费池的主调度位；新池质量不稳时不至于把主链路拖死。

---

## 11. 测试与验证

### 11.1 Rust 单测（引擎内置）

`gateway/cruise.rs::tests`：
- `classify_402_cools_long`
- `classify_429_and_5xx_cool_short`
- `classify_4xx_config_no_retry`
- `classify_200_with_quota_body_cools_long`
- `classify_other_transient`
- `quota_phrase_detection`
- `parse_endpoints_from_readme`
- `parse_api_key_with_prefix`
- `normalize_chat_endpoint_variants`
- `stats_rollover_clears_daily_counters`
- `event_ring_buffer_caps_at_200`
- `endpoint_fingerprint_ignores_query_and_trailing_slash`

`gateway/health.rs::tests`：
- `failure_402_degrades_long_cruise`
- `quota_error_in_body_degrades_long`

### 11.2 验证命令

```bash
cd app/src-tauri
cargo test --lib cruise
cargo test --lib health
cargo check --lib

cd ../..
cd app
npm run build       # gen-qa-stats + vue-tsc + vite
npm test            # vitest
```

当前基线（静态盘点）：Rust **1002 `#[test]` + 63 `#[tokio::test]`** / 前端 **186 个 spec、1900 个 `it()`** / IPC 注册 **283**（前端 `api/` 层 325 处 invoke 调用）。

> 若 `cargo test` 一启动就报 `0xc0000139`，不是业务代码问题：测试 harness 缺少
> comctl32 v6 清单，导致 `TaskDialogIndirect` 解析失败。本项目已修复：
> `build.rs` 输出 `rustc-link-search=native=OUT_DIR`，`lib.rs` 在 `cfg(test)` 下
> `#[link(name="resource", kind="static")]` 把 tauri-build 生成的 `resource.lib`
> 链进测试 exe；正式 bin 仍由 tauri-build 自动链接。

---

## 12. 已知缺口与后续增强

| 项 | 现状 | 建议 |
|---|---|---|
| 并发 hedging | 未启用，当前是顺序 failover | 可对 Top-2 候选做 200ms 延迟对冲，注意双倍消耗 |
| 领取额度识别 | 依赖页面文本正则，可能识别不到 | 可针对大厂领取页做站点级 selector 适配 |
| 领取自动化 | 需用户已登录；无法完全无人值守 | 保留 UI 兜底 + 登录态检测后提示 |
| API 配置合成 | 仅当领取页暴露 BaseURL/Key 才自动导入 | 可为常见平台内置「控制台 → Key」页面选择器 |
| Gitee 搜索 | 无 token 时可能 403/空 | 支持用户配置 Gitee Token |
| 雷达合规 | README 启发式 | 增加域名白名单/黑名单与 robots 说明 |
| 计费账本联动 | 巡航统计独立，未与 L6 Token 账本合并 | 后续把 `switchovers/coolings` 与 `TaskLedger` 关联 |
| 模型池质量 | 发现池 priority 6 | 引入延迟/成功率滑动窗口后再提升优先级 |

---

## 13. 运维速查

| 现象 | 排查 |
|---|---|
| 控制台显示引擎离线 | 网关未启动（`WTE_GATEWAY=off`）；或 `spawn_cruise` 未执行 |
| 扫描一直 `rate_limited` | 5 分钟节流；点「强制扫描」或等 300s |
| 扫描 0 新池 | GitHub/Gitee API 限额、关键词结果重复、README 无 `/v1` 地址 |
| 冷却节点不恢复 | `probe_node` 看 `/v1/models` 是否 200；Key 是否失效/欠费 |
| 自动领取失败 | 网页 AI 未挂载/未登录；领取页按钮文案不在正则内；可传 `selector_hint` |
| 清理发现池 | 删除 `%APPDATA%/WebToExeLhm/discovered_pools.json` 后重启网关（会重新扫描） |
| 清理统计 | 删除 `%APPDATA%/WebToExeLhm/cruise_stats.json`（跨天也会自动清零） |
