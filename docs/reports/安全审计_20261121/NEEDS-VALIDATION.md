# NEEDS-VALIDATION（WebToExeLhm / run-1）

本清单只收「有具体源码依据、但被一个明确未决事实卡住」的候选。按 skill 纪律：**本档不标严重度**，也不得当作已确认漏洞对外引用。

## 1. 局域网无鉴权领取配对码 → 接管 /v1/ws 任务通道

- 指纹：`gateway-pair-unauth-lan`
- 源码链路：`gateway/mod.rs:286` 绑 `0.0.0.0` → `remote_access.rs:80` 把私网判为可信（无需打开「允许公网」开关）→ `router.rs:252` `multimodal_pair` 无 Authorization 校验直接 `gen_pair_token()` → `ws.rs:128` 一次性消费 → `ws.rs:457` `task:start` 走 orchestrator 桥或 g++ 编译分支。
- 关键证据：`multimodal_pair` 函数签名只有 `State`，取不到 `headers`，结构上不可能鉴权；频控 `pair_rate_ok` 是同 IP 5 次/分钟，不是身份认证。
- 卡住的事实：运行期是否安装 `ORCH_BRIDGE`、以及 WS `task` 帧到执行器的实际权限边界，只能运行时观测。

## 2. 无鉴权 `/api/market/download/:id` 触发插件落盘安装

- 指纹：`gateway-market-unauth-install`
- 源码链路：`router.rs:96` 未鉴权路由组 → `market.rs:172` 无调用方校验 → `market.rs:204` SHA256 比对（内容受控）→ `market.rs:217` `install_zip_to` 写入 plugins 目录。
- 卡住的事实：插件安装后是否被 `plugin_runtime` 自动拉起（决定「未授权状态变更」能否升级为「未授权代码执行」）；市场清单能否运行期远端更新。

## 3. 看板端点无鉴权可读（模型池 / 配额 / 渠道健康）

- 指纹：`gateway-info-endpoints-unauth`
- 源码链路：`router.rs:472` `models`、`router.rs:410` `usage`、`router.rs:430` `provider_health` 三处 handler 均无 `headers` 参数；同文件 `router.rs:508` 只有 `chat_completions` 调 `check_auth`。
- 卡住的事实：运行期 `upstreams.json` 是否含私有渠道标识，决定暴露的敏感等级。

## 4.（上一轮 V8.4 审计遗留）主窗口二次拉起导致双实例先后退出

- 指纹：`v84-dual-instance-exit`
- 依据：实机观察一次，日志末行 10:07:21 正常登录、无退出异常。
- 卡住的事实：不可重复复现，缺退出码与进程树；可能与单实例锁、托盘退出路径、更新器互斥有关。

---

**为什么这一档这么多**：本机是真实用户目录 + 真实 `%APPDATA%` + 真实 8787 网关，没有操作系统级沙箱（断网、只读目标、资源限额全缺），按 skill 规则不得执行目标代码，也不得探测线上端点。因此所有依赖「实际请求一次」的结论只能停在这里。这也直接决定了 `confirmed` 档在本轮为空。
