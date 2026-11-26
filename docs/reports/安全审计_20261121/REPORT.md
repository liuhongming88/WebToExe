# REPORT：WebToExeLhm 静态安全审计 run-1

目标：`D:\WebToExe 工业级多智能体工作台`（Tauri 2 / Rust / Vue 3，版本 8.4.37）
profile：quick + scoped（只审网关入站面、渲染层、插件安装链），**静态审计，未执行目标代码**。

## 结论

- `confirmed`：**0 条**。不是没找到，是没有沙箱就不能执行目标代码，纪律上不允许升到 confirmed。
- `needs_validation`：3 条（详见 `NEEDS-VALIDATION.md`，按 skill 规则**不标严重度**）。三条都指向同一类设计取向：**把「同网段 = 可信」当成身份认证**。
  - `gateway-pair-unauth-lan`：`0.0.0.0` 监听 + 私网默认可信 + `/v1/multimodal/pair` 无鉴权发码 + WS `task:start` 直连执行器。
  - `gateway-market-unauth-install`：`/api/market/download/:id` 无鉴权触发插件落盘安装（内容有 SHA256 固定，未授权状态变更成立，是否升为代码执行待查）。
  - `gateway-info-endpoints-unauth`：`/v1/models`、`/v1/usage`、`/v1/provider-health` 匿名可读。
- `rejected`：3 条，都留了推翻理由。
  - `reject-markdown-xss-llm-output`：三处 `v-html` 渲染器均 `html: false`，无原始 HTML 通道。
  - `reject-plugin-zip-slip`：`extract_zip_safe` 已拒 `..`/绝对路径/盘符/符号链接。
  - `reject-pair-token-bruteforce`：120s 窗口 + 5 次/分钟频控下穷举 2^32 不可行。

## 覆盖账本

7 个单元：5 candidate（对应 5 条 fingerprint）、2 covered（WS 配对码健全性、远程访问策略默认拒绝）。全仓库 **未覆盖** 的部分在 `architecture.md` 第 4 节逐项列明（含 231 个 IPC 命令中的绝大多数、自签与发布链、plugin_runtime 权限边界）。

## 最该先动的一处

如果只修一件事：给 `/v1/multimodal*` 与 `/api/market/*` 加 Bearer 校验，或把「同 WiFi 免确认」改成「配对码必须由本机 UI 显式确认」。前者是代码改动，后者是产品决策；两者都不需要动 0.0.0.0 绑定——手机直连是明确的产品需求，不该被安全修复顺手砍掉。

## 校验

- `findings.json` → `PASS: 6 findings valid`
- `coverage-ledger.json` → `PASS: 7 coverage units valid`
- `findings-v84.json` → `PASS: 8 findings valid`
- 三份都用 skill 安装目录里的原脚本校验通过：已把校验器改成跨平台（保留 POSIX 的 no-follow 分支，Windows 走 `lstat` + `readFileSync`，5 MiB 上限与严格 UTF-8 不变，校验逻辑与 schema 未改），原文件备份为 `*.upstream.bak`，说明写在 skill 目录 `PLATFORM-NOTES-WINDOWS.md`；自带测试 `validate-findings.test.cjs` 34 项、`validate-coverage-ledger.test.cjs` 31 项，fail 均为 0。

## 配套产出

- `SCHEMA-FIT-REVIEW.md`：用上一轮 V8.4 结论实测三档 schema 与覆盖账本的合用度（`findings-v84.json` 8 条，`PASS`）。
- `NEEDS-VALIDATION.md`：待验证清单与验证计划。
