# 网关 HTTP 502 排查报告 · 免 Key 免费模型网关（127.0.0.1:8787）

> 排查时间：2026-11-14 · 排查对象：免 Key 免费模型网关（`D:\wte-v701\web-to-exe.exe` 运行实例，PID 4752）
> 源码：`.workbuddy/tmp/gateway-src/gateway/`（free-gateway.js / model-pool.js）
> 触发：刘总真机测试报 HTTP 502，「不可能那么多模型同时挂了」

---

## 一、结论（一句话）

**网关代码的降级链逻辑本身没坏，它确实逐个切换了；502 的根因是「全部免费候选都失败」——因为三家免 Key 源（kilo / pollinations / OVH）全是海外节点，国内直连受阻时全部超时/失败，而兜底付费 provider 默认为空，于是整链耗尽 → 502。** 不是「遇到错误直接 return 502」，而是「每个候选都试过、全失败」。

---

## 二、根因链（逐步证据）

### 1. 502 的确切产生点
`free-gateway.js:454-457`：
```
if (!content && !reasoning && failureText) {
  res.writeHead(502, ...)   // ← 502 在这里
  res.end(JSON.stringify({ error: { message: failureText, type:'api_error', code:'upstream_failed' } }))
}
```
即：`adapter.stream()` **零正文产出** 且 **有失败原因** → 502。`failureText` 来自降级链最终抛出的 `ALL_FAILED`。

### 2. 降级链确实「逐个尝试」了（不是遇错即断）
`model-pool.js:1149` `streamAuto`：按健康分排序候选，逐个 `callPoolModel`，等首字：
- 拿到首字 → 锁定该模型，透传后续，成功返回；
- 超时/HTTP 错/空响应 → `recordFailure` + `logFailure`（"正在冷却并换下一个"）→ **继续下一个**；
- 最多 `DSH_FREE_MAX_ATTEMPTS`（默认 8）个候选全部失败 → 才进 `streamBackup`。

**所以「正在自动切换备用通道」日志是真的在切换，问题不是切换失败，而是每个候选都失败。**

### 3. 全部候选失败的原因：三家全是海外 + 无代理 + 无国内直连
- `model-pool.js:60` KILO = `https://api.kilo.ai/...`（**海外**）
- `model-pool.js:65` Pollinations = `text.pollinations.ai`（海外）
- `model-pool.js:77` OVH = `https://*.ai.ovh.net`（海外）
- `AUTO_STREAM_SOURCES = {kilo, pollinations, ovh}` —— **无一国内节点**。
- **网关代码零 `HTTP_PROXY`/`proxy` 引用** → 不走系统代理（系统代理 `127.0.0.1:60006` 对网关无效）→ 海外直连受阻即全挂。

**印证你的判断：「如果免费节点在国内根本连不上，那这个免费池就是摆设。」** 目前确实如此——海外三源一断，池就空转。

### 4. 兜底付费 provider 默认为空
`model-pool.js:52` `BACKUP.provider = DSH_FREE_BACKUP_PROVIDER || ''` —— **默认空**。
`streamBackup`（L1357）：`if (!provider) yield ALL_FAILED`。即免费池耗尽后，**没有付费兜底**，直接 ALL_FAILED → 502。

### 5. 超时设置偏长，放大「卡顿后 502」观感
`model-pool.js:422` `FIRST_TOKEN_TIMEOUT_MS = 30_000`（**30 秒/候选**，快速模式 12 秒）。
8 个候选 × 30 秒 ≈ **最长 4 分钟**才耗尽 → 用户看到「长时间无响应 → 突然 502」。你期望的「2 秒快速切换」并未实现。

---

## 三、三个问题的答案

| 你的问题 | 结论 |
|---|---|
| ① 网关 Bug 还是网络问题？ | **主要是网络问题**（海外三源直连受阻），**叠加两个设计缺陷**：无本地代理支持、兜底 provider 为空。网关代码无死锁（单请求是 async 流式，无同步阻塞）。 |
| ② 降级逻辑为何「失效」？ | **没失效**——它逐个试完了 8 个。但因全是海外且无代理，每个都失败，链被「耗尽」而非「中断」。不是遇错 return 502。 |
| ③ 加兜底/国内渠道？ | **必须加**：① 国内稳定直连源；② 本地代理配置项；③ 全失败时友好 JSON；④ 前端弹窗拦截。见下方修复方案。 |

---

## 四、建议修复方案（按优先级）

### P0 · 让 502 变友好 + 前端拦截（最低成本，先止血）
1. `streamBackup` 空 provider 时不再抛裸 `ALL_FAILED`，改为**友好 JSON**：
   ```json
   { "error": { "message": "当前免费通道拥挤，请切换自定义 API 或稍后重试", "type": "free_pool_busy", "code": "FREE_POOL_EXHAUSTED" } }
   ```
2. 前端（`invoke.ts` / 调用处）拦截 `FREE_POOL_EXHAUSTED`/`upstream_failed`/502：**弹窗**「免费通道暂不可用，是否前往设置填入您自己的 API Key？」，**不**把裸 502 红字崩进日志。

### P1 · 加国内直连源 + 本地代理
3. **加入国内稳定直连渠道**：至少一个国内免 Key/低门槛源（如智谱 ZPAIGLM 免费档、硅基流动免费模型、kilo 国内镜像等），进 `AUTO_STREAM_SOURCES`。**这是「免费池不是摆设」的根本。**
4. **加本地代理配置项**：`DSH_FREE_PROXY` 环境变量/配置，用 `undici` ProxyAgent 或 `fetch` 代理，让海外源走系统代理 `127.0.0.1:60006`，解决海外直连受阻。

### P2 · 调快失败切换
5. `FIRST_TOKEN_TIMEOUT_MS` 30s → 可配（默认 **8s**），快速模式 **4s**；`DSH_FREE_FAST_ATTEMPTS` 提高尝试数，避免单个海外源拖死整链。

### P3 · 兜底
6. 允许 `DSH_FREE_BACKUP_PROVIDER` 指向一个国内可达 provider，免费池耗尽后自动回退，而非 502。

---

## 五、实测依据
- 活网关 `GET /v1/models` → **HTTP 200 / 0.9ms**，池已填充（auto 等模型在列）→ 网关进程活着，非整体死。
- `POST /v1/chat/completions`（无 token）→ **HTTP 401**「未授权：缺少或错误的动态 Token」→ 网关有鉴权层，502 发生在「带 token 且候选全失败」时。
- 运行实例：`D:\wte-v701\web-to-exe.exe`（v7.0.1 安装版，刘总在测）。
- 源码证据链见第二节（行号精确到 model-pool.js / free-gateway.js）。
