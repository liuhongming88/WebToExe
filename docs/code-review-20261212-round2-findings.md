# WebToExeLhm 第二轮全量找茬清单（2026-12-12 晚）

> **性质**：只读静态审查 + 可复现验证，**未修复/未改动/未提交任何源码**。交付给并行修复任务。
> **方法**：`code-review-bug-diagnosis` 技能（P0–P3 + 正确性/边界/安全/性能/坏味道五维）。
> **范围**：全仓 228 个 `.ts` + 174 个 `.rs`，重点精读安全扫描器、意图融合、工具循环、独立验收器、WS 网关状态机、上轮修复残留、统计口径；**不是**逐行 244k 行走查，是「按维度扫 + 对可疑点停下来追问」。
> **基线**：工作区干净，HEAD=`70fea51`。上轮报告的 P0/P1 多项已被并行任务修掉（见文末「上轮闭环核对」），本轮基于**最新代码**、避开重复结论。
> **证据**：标「已复现」者用 node 复刻源码正则/纯函数逻辑实测；标「静态推断」者只做代码走查。

---

## 审查概要与总体结论

| 维度 | 覆盖 | 结论 |
|---|---|---|
| 安全扫描器 | `utils/securityScan.ts` 全文 | **机制失效**：仲裁可绕过 + 规则写错导致漏检（本轮最重） |
| 意图与澄清 | `utils/intentClassifier.ts` mergeBrainAction 等 | **置信度混算**，弱判可越过澄清闸门 |
| 工具循环 | `stores/toolLoop.ts` 并发分组/写屏障/写后语法检查 | 缓存无竞态（好），但写后「增量验证」名不副实、存在编译器争用 |
| 独立验收 | `utils/independentVerifier.ts` 全文 | 无超时 + 证据只喂前 600 字 |
| 网关状态 | `src-tauri/src/gateway/ws.rs` 配对/限频/GC | sessions 有 GC，但配对态两张表无 GC；限频只覆盖一类帧 |
| 修复残留 | `probeCommand.ts` / `evidenceGate.ts` | 主漏洞已封，留少量语义与死代码瑕疵 |
| 口径漂移 | qa-stats / dashboard / FEATURE_SUMMARY | **本轮已一致**，上轮 P2-1/2-2 闭环 |

**结论：本轮无 P0（不夸大），但 P1×6 建议在合入前处理** —— 集中在「安全门禁形同虚设」与「置信度虚高导致不弹澄清」两处，都是**静默失效**（不报错、不崩溃，但防线不起作用），符合本仓历史上最易漏的静默 bug 类型。

---

## 问题清单

### P1 严重（建议本轮修）

#### P1-1 安全扫描仲裁可被「同行任意一个环境变量/JSX/模板插值」降级，出包拦截形同虚设（已复现）
- **位置**：`app/src/utils/securityScan.ts:129-133` `looksLikePlaceholder`、`:168-176` 证伪/仲裁、`:202-203` `blocked`
- **现象**：`hardcoded-secret`/`dynamic-eval` 这类 critical 命中，只要同一行里出现 `process.env`、`<div>`、`${...}`、`example`、`TODO` 之一，就被记 1 条反证 → 仲裁 `needs_review` → **不进 `confirmed` → `blocked` 永远可能不成立**。实测：
  ```
  const apiKey = "SK_REAL_1234567890abcdef"; const host = process.env.HOST;
    → 命中 hardcoded-secret，反证=[占位符/环境变量]，仲裁=needs_review（不阻断）
  eval(userInput); const el = <div>hi</div>;
    → 命中 dynamic-eval，反证=[占位符/环境变量]，仲裁=needs_review（不阻断）
  ```
- **根因**：① `looksLikePlaceholder` 对**整行**做 `test()`，不是对"命中的那个值"——同行出现 `process.env` 就把真密钥洗白；② 规则集里 `<[^>]+>`、`${?[A-Z_]+}`，`xxx|example|TODO` 极宽，**恰恰是危险代码最常见的形态**（JSX、模板字符串），反证方向搞反了，本该加重嫌疑；③ 仲裁 `refutes.length === 1 → needs_review` 意味着**只要有任何一条弱反证就不阻断**，而 `confirmed` 需 `refutes=0`。
- **建议修复方向**：`looksLikePlaceholder` 只对 `rule.test` 捕获到的**值片段**判定，而非整行；从反证表移除 `<[^>]+>` 与模板插值（或改为加重项）；仲裁改为「critical 命中默认 confirmed，反证需明确且充分才降级」，并把 `blocked` 改为 `confirmed || needs_review` 中 critical 也参与人工确认；补上述两行反例单测。

#### P1-2 `[+%f]` 字符类写错，Node 模板字符串 / Python f-string 命令注入完全漏检（已复现）
- **位置**：`app/src/utils/securityScan.ts:74` `shell-injection`、`:95` `path-traversal`
- **现象**：正则末尾 `[^\n]*[+%f]\s*(?:\w+|input|request|args)` 中的 `[+%f]` 是**字符类**（匹配 `+`、`%`、字母 `f` 三者之一），看注释意图应是「字符串 `+` 拼接或 `%f`/f-string 格式化」，写错成字符类后：
  ```
  child_process.exec(`cmd ${userInput}`);      → 命中规则=[]（静默漏检）
  os.system(f"rm -rf {user_dir}")             → 命中规则=[]（静默漏检）
  ```
  两行连 finding 都不产生，`blocked` 自然为 false。这是**最典型的两种命令注入形态**。
- **根因**：正则字符类与「格式化语法」混淆；且规则只覆盖 `+`/`%f`，没覆盖反引号模板字符串 `` `${...}` ``。
- **建议**：拆成两条规则或用 `(?:\+|%[sf]|\bf["']|\$\{)` 明确匹配拼接/格式化/插值；补 2 条反例单测断言「必须命中」。

#### P1-3 文档宣称「多 Agent 证伪」，实现只是 3 个正则 + 计数仲裁（注释与代码不符）
- **位置**：`securityScan.ts:1-13` 文件头、`:165-188` 三步实现
- **现象**：头注释写「① 攻击者给出**可复现路径的主张**（从哪个输入进来、落到哪个危险 sink）② 防守者反证（…**是否根本没被调用（死代码）**）③ 仲裁」，但实现里 `claim` 是规则表里的**固定字符串**、`refutes` 只有 `isCommentLike`/`looksLikePlaceholder`/`isTestLikePath` 三个行级谓词，**没有任何调用点/跨文件/数据流分析**，`scanSources` 也明说只逐行匹配。
- **根因**：文档描述的是目标形态，代码是最小可用版，两者未同步。
- **影响**：使用者（含模型与并行任务）会误以为已有死代码反证与 sink 追踪，从而高估门禁覆盖。
- **建议**：要么把头注释改成「行级启发式证伪（无数据流分析）」如实描述，要么补一层调用点检查；别让注释替实现背书。

#### P1-4 意图融合「置信度张冠李戴」：副脑 55 分弱判被抬到 85 分，越过 ≥70 澄清闸门（已复现）
- **位置**：`app/src/utils/intentClassifier.ts:312-325`（非冲突路径），`:333-340` `bump` 同款
- **现象**：`action` 采信副脑，但 `confidence = Math.max(base.confidence, brain.confidence)` 把**正则对另一个动作的置信度**当成副脑这个动作的置信度。实测：
  ```
  base=chat(85)   brain=create(55,free-pool) → create(85)  needsClarify=false ★
  base=analyze(88) brain=build(58,brain)     → build(88)  needsClarify=false ★
  base=chat(60)   brain=create(56,local)     → create(60)  needsClarify=true ★
  ```
- **根因**：`settledConflict` 只在 `base.action ∈ {create,modify,build} 且 base.confidence≥90` 时触发；**base 是 chat/analyze 时一律走非冲突路径**，无论副脑多弱都直接改 action，同时把 base 的高分继承过来。`needsClarify = confidence < 70`，于是 55 分弱判被 85 分背书，**不弹 Grill-Me 直接生成代码**。注释「避免弱判把高置信正则拉低」是有意为之，但设计本身错了。
- **影响**：与项目「≥70 不弹澄清」的门槛直接冲突，属于「做错方向还不问」的体验黑洞；且 `source=local`（断网关键词，注释明说「永不当语义权威」）同样走这条路改了 action。
- **建议**：非冲突路径的 confidence 应取 **`brain.confidence`**（或 `Math.min`），不要继承 base 分；`source !== realModel` 时不改 action 只透传语义；补 3 组反例单测断言「弱判必须 needsClarify=true」。

#### P1-5 独立验收器的 LLM 调用无超时，验收可挂死
- **位置**：`app/src/utils/independentVerifier.ts:142-181` `await input.llm([...])`
- **现象**：`try/catch` 只能接异常，接不住网关挂起；整个 `verifyDeliverable` 阻塞，上层「机械判死 → 语义判定」链路卡在语义层，既不 PASS 也不 UNKNOWN。
- **根因**：与上一轮 `devmode` 断言阶段同类（上轮已用 15s `Promise.race` 修掉），但验收器这条独立链路漏了。模块头写「任何异常都收敛成 UNKNOWN」，挂起不是异常。
- **建议**：同款 `Promise.race` + 15~30s 超时 → 收敛 UNKNOWN；把 `VerifierLlm` 类型扩成可带 `signal`。

#### P1-6 写后「增量验证」实为全项目 8 并发 g++，且可被并发预执行放大成编译器争用
- **位置**：`app/src/stores/toolLoop.ts:1674-1690`（每次写 `.cpp` 后自动 `syntax_check`）、`:181` `READ_ONLY_TOOLS` 含 `syntax_check`、`:1381-1405` `Promise.all` 预执行；`app/src/stores/toolRegistry.ts:863-872` `args:{}`；`app/src-tauri/src/commands/syntax_check.rs:96` 「收集 src/ 全部 .cpp，8 并发逐文件语法检查」
- **现象**：`syntax_check` 的 `args` 是空对象，后端对整个项目根跑 8 并发 `g++ -fsyntax-only`。于是每写一次 C++ 文件就**全项目重查一次**；又因为 `syntax_check` 在 `READ_ONLY_TOOLS` 里且 `preExecuted` 并发预执行不查 `readOnlyResultCache`，若模型一轮发 2 个 `syntax_check`，会**同时起两轮各 8 个 g++ 进程**（16 个），命中 AGENTS.md §2 `test_guard::toolchain()` 要防的真实编译器并发争用。
- **根因**：注释写「#2 增量验证：写盘后自动对单文件做语法检查」，但工具没有 `path` 参数、后端也没单文件模式 → 名不副实的「增量」。
- **建议**：给 `syntax_check` 加 `path` 参数 + 后端单文件快检；或在 `toolLoop` 写后按 `wp` 去重/节流（同一轮只跑一次）；把 `syntax_check` 从 `READ_ONLY_TOOLS` 的并发预执行白名单里单独标「不可并发」。

### P2 建议（性能/状态/坏味道，可排期）

| # | 位置 | 现象 / 根因 | 建议 |
|---|---|---|---|
| P2-1 | `gateway/ws.rs:83,85,115,166` | `pair_tokens` / `consumed` 两张 HashMap **无任何 GC**：`gc_sessions()`（`:217`，`:780` 有调用）只清 sessions；生成配对码与消费各留一条永久记录，长运行网关单调增长 | 在 `gc_sessions` 同一定时循环里 `retain` 掉 `expiry < now` 与 `consumed ts` 超 60s 的条目 |
| P2-2 | `gateway/ws.rs:193-203` `rate_ok` | 限频只作用于 task 帧（5 次/分钟），`screen:capture`（截屏）、`file:push/pull`、`artifact:list/get` **不受限**，可高频刷资源 | 给 `screen:capture` / `file:*` 加独立水位，或统一帧级限频 + 分类配额 |
| P2-3 | `gateway/ws.rs:121-126` | 注释「作废所有**尚未使用**的配对码」，实现是 `tokens.clear()` 清**全部**（含 `used=true`）。安全上没破（重放仍被 `consumed`/不存在挡下），但语义不符 | 改 `retain` 只删 `!used`，或改注释 |
| P2-4 | `utils/independentVerifier.ts:53-68` `artifactBrief` | 每个文件只喂**前 600 字**给语义校验员，`VERIFIER_SYSTEM` 又要求「只认证据、不许脑补」→ 证据不全时容易误判 PASS/UNKNOWN | 给大文件补尾部 + 关键符号摘要，或把 `maxPerFile` 提到可覆盖单文件主流规模并在 prompt 里标注「仅摘要」 |
| P2-5 | `utils/securityScan.ts:60` `hardcoded-secret` | 值字符集 `[A-Za-z0-9_\-+/=]{16,}` **不含 `.`**，JWT `eyJ... . ... . ...`、带点的 base64/域名式凭据一律漏检 | 补 `.` 到字符集，或单独一条 JWT 规则 |
| P2-6 | `utils/securityScan.ts:149-157` | `scannedFiles: files.length` 但 `if (!f?.code) continue` 跳过空文件，统计口径失真；`RULES` 全是**行级**正则，跨行拼接的注入/硬编码无法命中 | 用实际扫描计数；补少量跨行/窗口匹配规则 |
| P2-7 | `stores/toolLoop.ts:1381-1405` | `preExecuted` 只并发 **calls 前部第一段连续只读批次**，`[read, write, read, read]` 的后两个 read 不并发（注释已承认「前部」） | 允许在写屏障之后按段并发（每段仍需顺序屏障），或明确记为已知取舍 |
| P2-8 | `utils/evidenceGate.ts:30-31,55-73` | 上轮修复残留：`COUNT_KEY_RE` 含 `行|个|份|total` 等通用词且 `[^\d]{0,5}` 可跨标点，evidence 是整轮 2MB 拼接文本 → 仍可能把非计数数字收进 `verifiedSet`；`structuredNumbersOf` 的 `/:(\d+)\s*$/` 会把时间戳尾数（如 `12:30:45` 的 45）当 rg -c 计数 | `COUNT_KEY_RE` 收紧到结构化键 + 中文计数单位紧邻；`:digits` 只在 `probe_command`/`grep` 结果里采 |
| P2-9 | `utils/probeCommand.ts:36` `ALWAYS_BAN` | `$(` 是**两字符序列**，却在 `splitProbeArgs` 里用单字符 `ALWAYS_BAN.test(ch)` 逐字检查 → 永远不可能命中，注释「任何位置禁 `$(`」是死条款。当前白名单只放行 `.exe` + argv 直传，**不可达**，故不定 P1 | 改成对整串 `ALWAYS_BAN.test(text)` 预检，或删掉该注释条款 |
| P2-10 | `stores/agent.ts`(6736 行)、`devmode.ts`(3971)、`toolRegistry.ts`(3683)、`requirement.ts`(3186)、`toolLoop.ts`(2404) | 5 个 store 近 2 万行，远超可维护性阈值；`agent.ts:492` 自己还留着 `TODO(V6.3.0): 彻底重构 agentStore`，`taskStore.ts:200` 引用它 | 按 AGENTS.md「接线层薄」原则逐步拆纯函数到 `utils/`（本仓已有 `devmodePure.ts` 范式），别再往单体加逻辑 |
| P2-11 | `utils/securityScan.ts:215-224` `formatScanReport` | 文案「另有 N 条已反证排除」中的 `N = r.findings.length - actionable.length`，而 `actionable` 是 `verdict !== refuted` 的前 `maxItems` 条 → N 混入了被截断的 `needs_review` 条目，描述不准 | 单独统计 `refuted` 数量 |

### P3 提示
- `independentVerifier.ts:74` `text.match(/\{[\s\S]*\}/)` 贪婪到最后一个 `}`，模型多输出一段 JSON/解释就解析失败 → UNKNOWN（安全侧无害，仅可用性）。
- `intentClassifier.ts:334-340` `Math.max(base.confidence, Math.min(100, Math.round(brain.confidence)))` 在 `bump` 里**重复计算三次**，且同样继承 P1-4 的语义问题。
- `probeCommand.ts` 修复后 `PIPE_META`/`SHIM_NAMES`/`SHIM_EXT_RE`/`GIT_DENY_FLAG` 四层防线闭环，`GIT_READ_ONLY_SUBCOMMANDS` 已移除 `grep`/`config`（上轮 P1-5、P2-9 闭环）。
- `gateway/video_api.rs:380` 的 `std::thread::sleep(20ms)` 在 `wait_ready` 测试辅助函数里（非生产 async 路径），**不算阻塞运行时**；全仓 73 处 sleep 中 gateway 仅此一处。

---

## 优化方案优先级（给并行修复任务）

1. **先修安全门禁两刀**（P1-1 + P1-2）：反证只判命中值、仲裁收紧、`[+%f]` 改对、补 4 条反例单测。这两条决定「出包前拦截」是不是真的存在。
2. **再修置信度混算**（P1-4）：非冲突路径 confidence 取副脑分，弱判必须 `needsClarify`，补 3 组反例。
3. **补超时**（P1-5）：验收器 `Promise.race` 15~30s → UNKNOWN。
4. **语法检查收敛**（P1-6）：加 `path` 单文件模式 / 写后节流 / 禁止并发预执行。
5. **网关状态与限频**（P2-1/2/3）：GC 循环带上两张表、扩限频覆盖、修 clear 语义。
6. **残留与可维护性**（P2-8/9/10）：证据键收紧、`$(` 整串预检、巨型 store 拆分排期。

## 需确认的疑点

- P1-6 的「一轮两个 syntax_check → 16 个 g++」是**静态推断**（没实跑模型发双调用），需真机/工具循环回放确认；但「写后全项目 8 并发」由 `syntax_check.rs:96` 与 `args:{}` 直接坐实。
- P2-2 的其它帧不限频是否有意为之（协议 §5 可能只约定 task 帧限频），需查协议文档再决定改不改。
- 本轮未跑 `vue-tsc`/vitest/`cargo test --all-targets -j 1`（避免与并行修复任务抢资源），所有结论为静态审查 + node 复刻验证。
- `AGENTS.md` 第 1 条提到的在途改动：本轮开始时工作区已干净（HEAD `70fea51`），**无冲突可报**。

## 上轮闭环核对（交接用，确认并行任务已修）

| 上轮项 | 现状 |
|---|---|
| P0-1 探针命令注入 | **已封**：`probeCommand.ts` 四层防线（.exe-only 白名单、SHIM_NAMES/EXT、`PIPE_META`、`GIT_DENY_FLAG` 补 pager/ext-diff），`grep`/`config` 子命令已移除 |
| P1-1 断言阶段无超时 | **已修**：`devmode.ts:~1875` 加 `options.signal?.aborted` + 15s `Promise.race` |
| P1-2 数字审计只查存在性 | **已修**：`evidenceGate.ts` 改 `collectVerifiedNumbers` 计数键/单位绑定 + `structuredNumbersOf` |
| P1-3 16k 没修读不全根因 | **已修**：`read_file` 加 `startLine/endLine` 分段（见 FEATURE_SUMMARY 质量底账） |
| P2-1/2-2 dashboard 与文档口径漂移 | **已闭环**：qa-stats 3075/282/1383/432/62 与 `dashboard.html:107-109,161-163`、`FEATURE_SUMMARY.md:160` 三处完全一致 |

## 加分项

- `toolLoop.ts` 的 `readOnlyResultCache`/`fileReadCache` 只在**串行主循环**写入（`:1469`、`:1669-1676`），并发预执行只填 `preExecuted` Map，**共享缓存无竞态**；`toolCtx` 在 `Promise.all` 里每次 `{...}` 浅拷贝，也无共享可变状态。这块并发设计是干净的。
- `independentVerifier.ts` 的「机械判死 → 无 LLM 返回 UNKNOWN → 解析失败也不冒充 PASS」不撒谎纪律、`shouldHaltVerification` 连续 2 次 FAIL 熔断，方向正确。
- `gateway/ws.rs` 的配对码已升到 8 位 hex（≈4.3e9）、`consumed` 防重放 + `pt.used` 双保险、`gc_sessions` 有实际调用点（`:780`），非纸面机制。
- 上轮修复普遍**修根因不打补丁**（移除 npm 白名单而非只补正则、加分段读而非只抬阈值），符合用户偏好。
