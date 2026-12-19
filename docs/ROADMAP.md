# ROADMAP · 能力台账（Status Ledger）

> 目的：终结「已实现 / 半截 / 只设计 / 明确不做」四处散落、读者靠猜的局面。
>
> 规则：
> - **只收「有能力口径歧义」的条目**，纯功能清单看 `FEATURE_SUMMARY.md`，架构看 `code-wiki/Code-Wiki-V9.3.2.md`。
> - 每条必须有**证据定位**（文件:行 / 文档条目）；没有证据的不许写成 wired。
> - 状态只用五个值，不许自造：
>
> | 状态 | 含义 |
> |---|---|
> | `verified` | 已接线且真机/自动化验证过 |
> | `wired` | 已接线，但验证只到单测/编译级 |
> | `partial` | 主链存在，边界或兜底缺失 |
> | `design` | 只有设计/TODO/注释，没有生效代码 |
> | `parked` | 有意不做（含用户红线），不是欠账 |
>
> 最后核对：2026-12-17。

---

## A. 曾经「只入库未接线」——现已接线（注释过期，已修）

| # | 能力 | 状态 | 证据 |
|---|---|---|---|
| A1 | L6 经济路由：任务难度打分 → 三档模型（Cheap/Mid/Strong） | **wired** | `route/complexity.rs` 打分与 `tier_for`；`brain.rs:2400` 把档位写进请求体 `wte_tier`；`gateway/router.rs:41` 网关读取并剥离该字段、按档位调整候选顺序；`tier_for` 在未授权付费时把 Strong 压回 Mid（付费红线） |

> 历史误记：`lib.rs` 模块注释曾写「当前只入库，未接线」，与代码不符，已改为如实描述。教训同 `AGENTS.md` §3：**改接线必须同步改注释**，否则下一个读者会把已上线能力当成欠账。

---

## B. 仍是设计态（design）

| # | 能力 | 现状 | 缺口 | 证据 |
|---|---|---|---|---|
| B1 | 编译参数 TOML 档位 | 三档优先级 `toolchain 插件 > TOML > 硬编码` 已定，中间层未实现 | 需要一份编译参数 TOML schema + 合并规则 + 回退 | `orchestrator.rs:1810`、`:1824` 注释「本轮 TODO」 |
| B2 | 难度分数 HUD 透出 | 分数算了但只进账本与日志 | 需要新增前端协议字段（本轮刻意不改协议） | `brain.rs:3957` `let _ = route_score; // 诊断字段后续接 HUD 时再透出` |

---

## C. 部分闭环（partial）

| # | 能力 | 已有什么 | 缺什么 | 证据 |
|---|---|---|---|---|
| C1 | 提示词热更新 | 人格已「文件优先、配置兜底」（`personality.rs`） | 主脑协议 / 极简模式约束仍是源码常量，改一条要重编 | 见 `code-wiki/优化方案与进化方向-V9.3.2.md` §1.2；本项已在本次优化中处理，见 D 表 |
| C2 | 自进化端到端 | 沙箱 + 补丁 + 回滚 + 启动自动进化 + CLI 实证跑通 | 只能改「已提交基线」（git clone HEAD）；依赖模型额度；发行版需先绑定源码目录 | `FEATURE_SUMMARY.md` §十六-10 |
| C3 | 联邦问题报告 | P1 本地采集（指纹去重）+ P3 下行保留 | P2 上行需配置仓库与 token，默认关闭 | `FEATURE_SUMMARY.md` §十六-2 |
| C4 | 手机配对 / 一键 APK | WS 全链路测试通过；APK 产线与签名已实现 | 真机扫码在部分网络下失败（已加一键放行）；APK 未真机安装验证 | `FEATURE_SUMMARY.md` §十六-3/4 |
| C5 | 技能大脑 repo3 命中 | 只 surface 候选 + 精确插件名提示 | 绝不自动安装（红线：安装必须过黄卡确认）；长中文需求不一定命中元数据 | `FEATURE_SUMMARY.md` §十六-21 |

---

## D. 本次优化已落地（2026-12-17）

| # | 项 | 做法 |
|---|---|---|
| D1 | 文档口径单一化 | `docs/CODE_WIKI.md` 改为指路页，正文收敛到 `code-wiki/Code-Wiki-V9.3.2.md`；数字唯一权威 = `app/src/data/qa-stats.json` |
| D2 | 能力台账 | 本文件（ROADMAP）建立，取代 FEATURE_SUMMARY 表格里的状态混写 |
| D3 | 根目录杂物清理 | `app/scripts/clean-root-junk.ps1`：默认 dry-run，`-Apply` 才把日志/`tmp_*` 移入 `.local-trash/<日期>/`（大件工具链与旧安装包不动，交用户决定） |
| D4 | 过期注释修正 | `lib.rs` 的 `route` 模块注释改为如实描述（已接线） |
| D5 | 主脑协议提示词外置 | `orchestrator.rs` 的 `BRAIN_PROTOCOL_SYSTEM` / `MINIMAL_MODE_CONSTRAINT` 改为「文件优先 + 内置默认兜底」，改文件即可生效（无需重编）。**2026-12-18 补护栏**：`PROMPT_VERSION` 版本戳 + `PROMPT_REQUIRED_RULES` 铁律白名单，文件够长但删掉「安全红线铁律」「update_plan」等必需短语时整份不生效并写 `brain.log`；`builtin_defaults_satisfy_their_own_required_rules` 守「规则表 ↔ 默认正文」自洽，防止护栏反噬成永久回退 |
| D6 | God File 拆分第一步（brain） | `brain.rs` 6655 → 6035 行的两块清晰边界已切出：`brain/free_pool.rs`（免费池通道常量 + 非流式/流式补全 + 单次请求 + 配置派生，约 300 行）与 `brain/routing.rs`（自动择优、健康度评分、402 冻结、轮询环，约 354 行）。子模块 `use super::*` 复用父模块的 `CHAT_GATE`/`diag`/`consume_sse_line`，`pub(super)` + `use routing::*` 保调用点零改动；`cargo test --all-targets -j 1` 全绿（lib 1377 passed / 0 failed / 42 ignored） |
| D7 | 免费池通道级冷却（2026-12-18） | 实测驱动：两侧都不通时每个请求都先各花 0.6~2s 撞墙再降级。`brain/free_pool.rs` 加进程内冷却表（不落盘，重启即视为可能恢复）：命中 `BRAIN_RATE_LIMITED`/`BRAIN_PAYMENT_REQUIRED`/`BRAIN_HTTP_ERROR`/`BRAIN_UPSTREAM_DOWN` 后该通道冷却 10 分钟，直接跳过不发请求；连接超时/解析失败**不冷却**（把瞬时故障误判成封禁会让通道白关 10 分钟）。错误码同时细分：402 付费墙单独成码、5xx 单独成 `BRAIN_UPSTREAM_DOWN` |
| D8 | 免费池失败原因如实化 + 联网体检（2026-12-18） | 老坑：`chat_free_pool_with_timeout` 不管真实原因（402/429/5xx/全冷却）都返回「免费池响应超时，已使用本地正则清洗」，排查时被带去查网络，真实原因是付费墙。改为循环内收集 `Vec<String> reasons`（冷却中／额度不足／返回空内容／`e.message`），由纯函数 `free_pool_failure_message(reasons, action)` 拼出「通道名 + 真实状态码 + 后续动作」；零原因时明说「没有可用通道」而不是甩超时。同时把手工探测固化成可重复命令 `cargo test --lib -j 1 free_pool_live_check -- --ignored --nocapture`（三探：pollinations 目录／pollinations chat／OVH chat，只打印不断言——免费池全挂是常态，断言会让用例常红） |
| D9 | 圆桌（群聊）逐条修复（2026-12-20） | ①**裁决解析否定优先**：`"不通过".contains("通过")==true` 曾把否定读成通过并清空修复方案，改 `is_negated_pass` + `verdict_from_token` 纯函数，`verdict_of` 改精确匹配；②**停止 `debate.jsonl` 前后端双写**：后端 `convene_roundtable` 为唯一写入方，`project`/`round` 由调用方传入（曾同一条主席裁决落两遍、且一条按项目筛不到）；③**真两轮讨论**：第一轮陈述 → 第二轮互相质疑 + Healer 兼任主席仲裁，`RoundSpeech.round` 区分轮次，`final_positions` 保证失败发言不覆盖已成功立场；④**预算耗尽如实透出**：`BUDGET_EXCEEDED` 分支在 `agent.ts` 显示中止原因而非静默降级；⑤**日志轮转**：`debate.jsonl` 超 5 MB 轮转到 `debate.1.jsonl`，读取时跨文件补齐（否则轮转后面板像历史被清空）；⑥**工具化**：`convene_roundtable`（LOW 风险、按需披露）让主脑能主动召集任意议题圆桌，后端 `convene_topic` 用通用评审提示词而非编译修复提示词 |

---

## E. 有意不做（parked，不是欠账）

| # | 能力 | 为什么不做 |
|---|---|---|
| E1 | 外部 IM 渠道（WhatsApp/Telegram/Discord/Slack…） | 用户红线「不要外接」；20+ IM 协议自研与维护成本不成比例。已有远程入口抽象：`remote://task` + WebChat + 手机遥控 + webhook |
| E2 | Rust / Go / Java 构建器 | 明确 `UNSUPPORTED_LANGUAGE` 拒绝，不偷偷改写成 C++（宁可如实拒绝，不假装支持） |
| E3 | 交互插话语义改 `steer` | 当前是「排队 + 人工确认」（确定性交付锁优先）。改 steer 需重构交付锁/需求账本/任务图，收益未证明 |
| E4 | 接入 anthropics/skills 等外部技能代码 | 用户红线「不要外接」。只吸收功能，不 vendoring（见 `AGENTS.md` §7） |

---

## F. 已知风险（非功能缺口，但会咬人）

| # | 风险 | 观测 |
|---|---|---|
| F1 | 免费池作为默认主链路 | `brain.rs` 默认 Pollinations/OVH，4s 超时 + 快速降级；单日曾超配额 75 倍触发 429（`FEATURE_SUMMARY.md` §十六-15）。**2026-12-17 已加逃生阀**：`BrainConfig.free_pool_mode = direct｜gateway`（默认 `direct`＝老行为），选 `gateway` 时无 Key 场景不再直连境外匿名池，改落本地 8787 网关（预算/熔断/记账生效）。UI 在模型网关面板「免费模型池」卡片顶部。**2026-12-18 实测（本机 IP，三次探测）**：pollinations `/models` 只剩 `openai-fast` 一款且 `reasoning=true`，匿名 chat 在 400/402/503 之间抖动（402＝付费墙）；OVH 匿名档全模型 429。结论：**免费直连已经撑不起主链路**。**2026-12-18 已按用户确认翻转默认值**：`free_pool_mode` 缺省/未知值一律按 `gateway` 处理（前端下拉同步改成 gateway 默认，选 direct 时面板给黄色提示「境外匿名池实测多已限流/付费墙」）；显式 `direct` 仍完整保留为可回退开关。守门单测 `free_pool_mode_defaults_to_gateway_and_direct_still_works` + `auto_route_without_keys_never_leaves_empty_base_url` 同时覆盖「默认不外跳」与「显式 direct 仍是旧行为」 |
| F2 | 免费模型别名路由不稳 | `auto`/`fast` 别名曾落到推理模型，一次请求吞 31.7 万 token。**2026-12-18 已修**：`catalog::is_reasoning_model()` 显式名单（含名字看不出来的 `openai-fast`＝GPT-OSS 20B Reasoning、`gpt-oss-*`）+ 关键词兜底；`upstream::deprioritize_reasoning()` 在档位排序之后把推理模型整体挪到候选链尾（唯一例外：`strong` 档且非 `fast` 通道）；`/v1/models` 每条带 `reasoning` 标记，外部 Agent 可自行避开。**注意**：brain 直连免费池仍固定用 `FREE_POLL_MODEL="openai-fast"`（境外直连不经过网关调度），若日后 429 复发，优先怀疑这里 |
| F3 | 真机强耦合测试 | `cargo test` 需 `-j 1`；真实工具链用例需 `test_guard` 串行锁（`AGENTS.md` §2）。2026-12-17 实测补两条：① `commands::terminal::pty_executes_in_project_root…` 在**无交互桌面**会话下 ConPTY 创建必失败（`HRESULT -2147024890`），已改为「环境不支持则 SKIP」。② `builder::python::offline_bundle_imports_without_pip_or_network` 全量跑红、单跑绿（并行被进程强杀），已补 `test_guard::toolchain()` 串行锁 |
| F4 | 巨型单文件 | `brain.rs` ~6035 行（已从 6655 拆出 `free_pool`/`routing`，见 D6）、`skills.rs` ~4460、`orchestrator.rs` ~4260（见优化方案 §1.1）。剩余待拆顺序：请求体构造 + SSE 解析 → 代码生成/审查 → 账本记账 → `plugin_runtime` / `lib.rs` 装配层 |
