# WebToExeLhm 轻量代码审查 · 找茬清单（2026-12-12）

> **性质**：只读静态审查，**未修复任何一行代码**，也不提交。交付给并行修复/优化任务。
> **方法**：`code-review-bug-diagnosis` 技能（P0–P3 分级 + 正确性/边界/安全/性能/坏味道五维扫描）。
> **范围**：工作区在途改动（14 改 + 4 新增，274 插入）及其联动模块；**不是**全量 119k 前端 + 124k Rust 逐行走查。
> **证据**：标「已复现」者均用 node 复刻源码正则/解析逻辑、或隔离临时目录 git 实验实测；标「需真机复核」者只做静态推断。

---

## 审查概要

| 项 | 内容 |
|---|---|
| 语言/规模 | TypeScript（前端 store/utils + 4 新增 spec）、Rust 1 处联动（multiend.rs 只读） |
| 重点维度 | 安全（白名单绕过）、正确性（审计有效性）、边界与异常（超时/预算）、性能、坏味道 |
| 核心对象 | `probe_command` 只读探针、`evidenceGate` 数字出处审计、`outputHygiene` 截断+诊断摘要、`devmode` 三阶段分析车道、统计口径文档 |
| 问题总数 | **P0×1 · P1×5 · P2×9 · P3×4**，另 4 项需确认疑点 |

## 总体结论

**有必改项，不建议直接合入在途改动。** 主因是新增「只读探针」的安全边界存在一条**完整可复现的命令注入链**（P0-1），且该工具被标为 `low` 风险、无黄卡确认。次因是分析车道新增的模型调用没有超时/中止保护（P1-1），以及数字审计只做「数字是否存在」的字符串匹配、并不能真正证明出处（P1-2）。其余多为口径漂移、成本与边界问题。

亮点也明确：`prefaceOnly` 改用 `rawText` 判定、`toolLoop.READ_ONLY_TOOLS` 同步、头尾截断+诊断摘要的方向都对，问题集中在**边界收紧**而非方向错误。

---

## 问题清单（按优先级）

### P0 致命（必须改，阻塞上线）

#### P0-1 只读探针命令注入：白名单被绕过 → `cmd.exe` 管道执行任意程序（已复现）

- **位置**
  - `app/src/utils/probeCommand.ts:61` `NPM_LS_FLAG`
  - `app/src/utils/probeCommand.ts:67-99` `splitProbeArgs`（引号内不查 `SHELL_META`）
  - `app/src/utils/probeCommand.ts:134-144` `checkArgs("npm")`
  - `app/src/stores/toolRegistry.ts:775-825` 注册（`:3336` 标 `LOW_RISK`）
  - `app/src/stores/toolRegistry.ts:3400` 附近 `checkPermissionGate` 对 low 无条件放行
  - `app/src-tauri/src/commands/multiend.rs:648-670` `run_command_blocking` + `:312-357` `resolve_command`
- **现象**：`probe_command` 传 `npm ls "--depth=0|calc"` 能通过全部前端白名单校验并执行；`|` 被 `cmd.exe` 当管道解析，可拉起任意进程。构造已实测：
  ```
  splitProbeArgs('npm ls "--depth=0|calc"') → tokens ["npm","ls","--depth=0|calc"]
  NPM_LS_FLAG.test("--depth=0|calc")       → true   ★ 放行
  parseProbeCommand 结果                     → ok: true
  ```
  同类放行还有 `--depth=0&whoami`。
- **根因**（四段链条，缺一不可，故为「根因级」而非补丁级）
  1. `splitProbeArgs` 在 `quote` 分支直接 `cur += ch` 并 `continue`，**引号内完全跳过 `SHELL_META` 检查**，且最终 token 不带引号；
  2. `NPM_LS_FLAG` 的 `--depth(=|$)` 是**前缀匹配**且用 `test()` 不要求全串匹配，尾部附加内容被忽略；
  3. 后端 `resolve_command("npm")` 按 `exe/cmd/bat/""` 搜 PATH 命中 `npm.cmd` → `is_shim=true` → `cmd.exe /C <npm.cmd> ls --depth=0|calc`（`run_command_via_cmd_shim_passes_args` 测试即为此路径）；Rust `Command::args` 不为 `|` 加引号，cmd 将其解释为管道；
  4. `LOW_RISK_TOOLS` 含 `probe_command`，`checkPermissionGate` 对 `low` 直接 `return {allowed:true}` —— **无黄卡、无审批、无任何二次确认**。
  - 附带矛盾：`probeCommand.ts:1-11` 与 `toolRegistry.ts:3336` 均声明「不走 shell」，与该二进制实际走 `cmd.exe /C` 不符（注释与代码不符）。
- **建议修复方向**（不实施）
  - `NPM_LS_FLAG` 全串匹配：`^(?:--depth=\d+|--json|--all|--long|--parseable|--prod|--omit(?:=\S+)?|-g|--global|--silent)$`；
  - `splitProbeArgs` 在**返回前对每个 token 再跑一次 `SHELL_META`**（比在引号内检查更不易漏）；
  - 最小面收敛：**把 `npm` 从 `PROBE_BINARIES` 移除** —— 计数类需求（`rg --files` / `findstr /R /N` / `git ls-files`）根本用不到 npm；
  - 后端为 `run_command` 增加 `no_shell: bool`，探针专用、强制 `Command::new` 直起，杜绝 `cmd.exe` 解释；
  - 补单测：`"npm ls \"--depth=0|calc\""`、`"npm ls --depth=0&whoami"` 必须 `ok:false`（当前 `probe-command.spec.ts` 只测了裸 `|` 在引号外）。

### P1 严重（特定条件下出错，建议本轮修）

#### P1-1 断言清单阶段新增一次模型调用，无超时/无中止保护，最坏阻塞约 360s
- **位置**：`app/src/stores/devmode.ts:1866-1892`（`this.beginStreamTurn()` + `await api.devChatWithTools(..., [], 1200)`）
- **现象**：网关挂起时分析主流程卡死；用户点「停止」也不生效（`options.signal` 只在 `runModelToolLoop` 的 `isAborted` 里用，此处未接）。
- **根因**：`brain/tools.rs:465` 设 `cfg.timeout_ms = 180_000`，`:495` reqwest 180s + connect 10s；`:350-376` `chat_with_tools_dev_with_fallback` 在 `is_channel_failure` 时**再切 fallback 重试一次** → 最坏翻倍。`try/catch` 只能接异常，接不住 hang。注释「失败/为空都直接跳过，绝不阻塞分析主流程」与事实不符。
- **建议**：给该次调用加 `AbortSignal`/`Promise.race` 超时（建议 ≤15s，断言是可选增益）；把 `options.signal?.aborted` 也作为跳过条件；超时后 `planBlock=""` 直接进取证阶段。

#### P1-2 数字出处审计只查「数字是否出现」，不能证明出处（已复现）
- **位置**：`app/src/utils/evidenceGate.ts:27-31` `numberMentioned`、`:38-56` `auditReportNumbers`
- **现象**：报告写「305 行」、证据里只有 `port 305` → 判 `verified`；「48 个测试」遇 `exitCode 48` 同样判已验证。已实测三组假阴性。
- **根因**：`(?:^|[^0-9])305(?![0-9])` 是纯数字存在性匹配，未绑定单位/上下文/来源工具；`evidenceTextOf` 把 20 轮结果拼成一个大 pool 后全池搜索，噪声更多。
- **影响**：这项改造的目的就是治「298 报成 305」，但**最典型的编造场景仍会被漏报**（证据里恰好有同数字的行号、端口、时间戳、退出码）。`evidence-gate.spec.ts` 的 `numberMentioned("305","行数: 305")` 只覆盖了「数字存在」，没覆盖「单位/语义不符」。
- **建议**：`numberMentioned` 升级为「数字 + 同一单位或紧邻 key」匹配（如 `305\s*行|stdoutLines["\s:]+305|305\s*lines?`）；或只从 `probe_command` 返回的 `stdoutLines`/`rg -c` 结构化字段建证据集，别用全文本 pool；补反例单测。

#### P1-3 `maxToolChars: 16_000` 没有解决「核心文件读不全」的根因
- **位置**：`app/src/stores/devmode.ts:1931`；`app/src/utils/outputHygiene.ts:69-72`（file 类仍 `text.slice(0, maxChars)`）；`app/src/stores/toolLoop.ts:824`（默认 6000、上限 20000）
- **现象**：注释称「核心文件一次读不全就会被截断，模型只能猜…16k 是安全且必要的」，但 `read_file` 属 `FILE_QUERY_TOOLS`（`outputHygiene.ts:14-29`），截断分支**只保留头部**。>16k 的文件依旧只给前半段，猜的根因仍在。
- **根因**：只抬阈值、未改 file 类的截断策略，也没给 `read_file` 加分段/offset 参数。
- **建议**：给 `read_file` 加 `offset`/`limit` 分段读（配合 `probe_command` 的 `findstr /R /N "^"` 先取行数），或让分析车道对 file 类也走「头尾 + 行号导航」；仅抬阈值属打补丁。

#### P1-4 `STRUCTURED_ANALYSIS_TOOLS` 授权校验被放宽，破坏「最小授权」语义
- **位置**：`app/src/stores/devmode.ts:1800`、`:247`；`app/src/stores/employee.ts:307`
- **现象**：原来要求 `finish` + `list_dir|read_file|grep` 之一；现在 `["list_dir","read_file","grep","probe_command"]` 任一即可，于是**「probe_command + finish」也算合法授权**。
- **根因**：把新增工具直接塞进 `some()` 的候选集，未区分「能力」与「最小读集」。
- **影响**：`devmode.ts:244` 注释「步骤授权只能收窄执行边界」被削弱；模型可能只用 `rg --files` 就「完成」分析，绕过 `read_file`。
- **建议**：校验拆成两段：`finish` 必选 + `list_dir|read_file|grep` 至少一个，`probe_command` 单独作为可选增量。

#### P1-5 `git grep --open-files-in-pager` 白名单绕过（需真机复核）
- **位置**：`app/src/utils/probeCommand.ts:33-51`（`GIT_READ_ONLY_SUBCOMMANDS` 含 `grep`）、`:54` `GIT_DENY_FLAG`、`:108-126` `checkArgs("git")`
- **现象**：`git grep --open-files-in-pager=where.exe foo` 可通过（sub 取首个非 flag 的 `grep`，`--open-files-in-pager=...` 不匹配任何 deny 项，`SHELL_META` 不含 `=`）。git 内部会启动指定 pager 程序 → 「只读探针」可拉起外部进程。
- **根因**：`checkArgs` 的 for 循环是**参数黑名单**（只拒 `GIT_DENY_FLAG`），不是白名单；`GIT_DENY_FLAG` 未覆盖 `--open-files-in-pager`、`--ext-diff`、`--file` 等可执行/改环境参数。
- **建议**：`GIT_READ_ONLY_SUBCOMMANDS` 移除 `grep`（计数用 `rg -c` 已足够），或把 git 参数改为严格白名单；补 `--open-files-in-pager` 拒绝单测。
- **分寸**：前端 `splitProbeArgs` 会切开含空格的 pager 命令且拒 `>`/`|`，故**任意参数化 RCE 尚不成立**；此处定 P1 是「只读边界被突破」，非「确定 RCE」。

### P2 建议（性能/口径/坏味道，可排期）

| # | 位置 | 现象 / 根因 | 建议 |
|---|---|---|---|
| P2-1 | `docs/dashboard.html:159,162,163,164` | **统计口径漂移（AGENTS.md 第 3 条明令核对的三处之一）**：KPI 区已刷成 1383/3058/432/62，bars 区仍是 `Rust 单测（1300）ignored 34`、`前端 vitest（3012）277 spec`、`IPC 注册一致性（405）`，`:159` 还有孤立 `34`。同页自相矛盾 | 由 `qa-stats.json` 生成或一次性同步 4 处；加个 CI 校验防止再漂 |
| P2-2 | `docs/FEATURE_SUMMARY.md:160` vs `app/src/data/qa-stats.json` | 文档写 `3,059 passed`，qa-stats 为 `3058`（差 1）；疑为在途新增 spec 尚未复跑就手写预期值 | 复跑 vitest 后以实测数为准，两边统一 |
| P2-3 | `devmode.ts:1928` `maxTurns 12→20`、`:1932` `maxTokens 6144` 不变、`:1933` `maxContextChars` 不变 | 轮数翻倍但上下文/token 预算不变，新增 1600 字 `planBlock` + 更长系统提示，反而更早触发上下文压缩丢证据；模型调用次数 +1、工具轮次上限 +8，成本明显上升 | 用 `maxTurns` 与 `maxContextChars` 联动预算；断言阶段设为可选（配置开关） |
| P2-4 | `app/src/utils/outputHygiene.ts:78-96` `diagnosticDigest` | `DIAG_LINE_RE` 含 `panic:` 但不含 `panicked at`，Rust 运行时 `thread 'main' panicked at ...` 实测漏检；`Error:` 等大小写变体也漏（未加 `i`） | 补 `panicked at`、`FAILED`、`AssertionError`、加 `i` 标志 |
| P2-5 | `app/src/stores/toolLoop.ts:601-612` `resultPayload` | `jsonDiagnosticDigest(text)` 结果**拼在 display 前且不计入 `maxChars`**，实际进上下文字符 = digest(≤12 行) + display(maxChars) + note，突破预算契约 | 把 digest 纳入预算（从 display 份额里扣），或限制 digest 字符上限 |
| P2-6 | `app/src/utils/evidenceGate.ts:21-22` `CLAIM_RE` | `%`/`ms`/`秒` 被当计数单位，报告写「成功率 95%」「延迟 200ms」会被列进「未找到出处」页脚（实测 3 组假阳性），页脚文案「用 probe_command 复核」对这类数字无意义 | 从单位表移除 `%`/`ms`/`秒`，或按单位分组给不同提示语 |
| P2-7 | `app/src/utils/evidenceGate.ts:38-55` + `:74-93` | 每个数字对**最大 2,000,000 字符** pool 跑一次 `new RegExp(...).test`，50 个数字 ≈ 100MB 字符扫描且每次重新编译正则；`evidenceTextOf` 也整库拼接 | 预编译/缓存正则，或先把证据抽成 `Set<number>` 再 O(1) 查 |
| P2-8 | `app/src/stores/toolRegistry.ts:402` `ON_DEMAND_TOOLS`、`:444-447` `register` | `probe_command` 不在 `ON_DEMAND_TOOLS` → `tier="core"`，每次请求都带约 300 字完整 description，与「渐进式披露（core/on-demand 两层）」设计不符 | 归入 on-demand，或精简 description |
| P2-9 | `app/src/utils/probeCommand.ts:108-126` `checkArgs("git")` | `config` 分支用 `args.some(--get/--list)` 的**存在性**代替 action 互斥性，`--global/--file/--add/--unset/--replace-all/--edit` 均未进 deny。隔离实测 `git config --get user.name --file <tmp> user.name PWNED` 被 git 自身 `wrong number of arguments` 挡下（**未构成实际写入**），但安全性依赖上游参数解析细节 | 改为「有且仅有一个查询 action + 只允许 `--get/--list/-l` 与单个 key」的严格白名单 |

### P3 提示（风格/边界，可选）

| # | 位置 | 说明 |
|---|---|---|
| P3-1 | `toolRegistry.ts:810` 附近 | `stdout: out.trim().slice(0,6000)` 但 `truncated: out.length > 6000` 用未 trim 长度，尾部换行多时标记 truncated 却没真截断 |
| P3-2 | `outputHygiene.ts:73-79` | `truncateToolOutput` 在 `maxChars ≤ 62` 时 display 恒为 62 字符（实测 50/10 超预算）；但 `toolLoop.ts:824` 有 `Math.max(500,...)`，**当前调用链不可达**，属纯函数契约缺陷 |
| P3-3 | `outputHygiene.ts:101-105` `jsonDiagnosticDigest` | `.replace(/\\n/g,"\n")` 会把 JSON 中 `C:\\new` 的 `\\n` 误还原成换行，制造伪行 |
| P3-4 | `probeCommand.ts:67-99` | 引号闭合后未强制结束 token，`rg "foo"bar` 合成 `foobar`；`evidenceGate.ts:45` 模块级全局正则 `CLAIM_RE.lastIndex` 复用（当前同步循环无重入，仅提示） |

---

## 关键修复方向（给并行任务，不含实际代码改动）

1. **先封 P0-1**：移除 `npm` 白名单 + `NPM_LS_FLAG` 全串匹配 + token 级 `SHELL_META` 复检 + 补 2 条反例单测。这是唯一阻塞项。
2. **再补超时与中止**（P1-1）：断言阶段 15s 超时 + `signal` 检查。
3. **审计有效性**（P1-2 + P2-6/7）：证据集结构化、单位绑定、去假阳性、缓存正则。
4. **口径同步**（P2-1/2）：`qa-stats.json` → `dashboard.html` 4 行 → `FEATURE_SUMMARY.md` 一处，复跑 vitest 后统一。
5. **授权与预算**（P1-3/4、P2-3/5）：最小授权拆分、file 类分段读、digest 计入预算、轮数与上下文联动。

## 需确认的疑点（上下文不足，交用户/并行任务拍板）

- **P1-5** 的 `git grep --open-files-in-pager` 是否在本机 git 版本真能拉起进程（我只做静态推断 + 白名单复刻，未实跑以免起外部程序）。
- `docs/FEATURE_SUMMARY.md:160` 的 `3,059` 是否为「在途新增 spec 复跑后的预期值」——若是，需以实测为准而非提前手写。
- 在途改动（14 改 + 4 新增）与另一会话的提交策略：本报告**未改动、未提交任何文件**，仅新增本文档；并行修复任务落地前建议先确认这批在途改动的归属。
- 本次为「轻量」审查，未覆盖 Rust 侧 174 个 `.rs` 与 106 个 store 的全量走查；未做 `vue-tsc`/vitest/cargo test 实跑（避免与并行任务抢资源）。

## 加分项（写得好的地方）

- `devmode.ts:2040` `prefaceOnly` 从 `text` 改回 `rawText` 判定，正确隔离了页脚对结论判定的干扰。
- `toolLoop.ts:178-185` `READ_ONLY_TOOLS` 与 `toolRegistry.ts:3334` `LOW_RISK_TOOLS`、`managerAgent.ts` 三个角色白名单、`employee.ts` 常量**同步到位**，无悬空引用（全仓 grep 8 处闭环）。
- `outputHygiene.ts` 头尾截断 + `jsonDiagnosticDigest` 先还原 `\n` 再抽错误行的思路正确，抓 gcc/clang/rustc/tsc 主流格式（实测 `main.cpp:10:5: error:` / `error[E0308]` / `error TS2304` 均命中）。
- `probe-command.spec.ts` / `evidence-gate.spec.ts` 纯函数单测分工清晰，符合 AGENTS.md「新增纯函数优先、接线层薄」。
