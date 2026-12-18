# AGENTS.md — 协作约定（给在本仓库工作的 AI agent）

> 本文件约束「怎么干活」，不描述「代码是什么」。进会话先读这一页，能少踩一轮往返。
> 项目背景见 `docs/FEATURE_SUMMARY.md`；质量底账见 `app/src/data/qa-stats.json`（`npm run qa:stats` 生成）。

## 0. 硬红线（不可违反）
- **只做本地提交，不 push 远端**，除非用户明确说 push。
- 版本号 **`9.3.2` / `V9.3`**；协议帧 `{v,type,ts,id,payload}` 不改。
- 打包只走 `app/scripts/build-release.ps1`（强制签名私钥、清旧 `.sig`、构建后验签）。不要手搓 `tauri build` 出包。
- 弹窗**一律置顶层**（用户红线：遮挡就是 bug）。
- 根目录 `scripts/` 被 `.gitignore` 忽略（第 80 行 `/scripts/`）。发版相关脚本放 **`app/scripts/`**（受控），别往根 `scripts/` 写。

## 1. 发现问题就当场说，别等它变成阻塞
最浪费时间的不是技术判断失误，是「第一眼看到了、却憋到最后才讲」。特别是：
- 动手前先看 `git status` / `git diff --stat`。**工作区常有另一会话的在途改动**（可能几千行）。如果自己的修复会和它们耦合在同一批文件，**第一句话就报告并让用户拍板提交策略**，不要闷头改到提交时才解释「为什么不能提交」。
- **提交只用显式文件列表**：多会话并行时给每个会话设 `WTE_SESSION_ID`，先 `node app/scripts/commit-guard.mjs claim`（不带参数 = 当前全部未提交改动），提交前 `node app/scripts/commit-guard.mjs check`——超过 40 文件 / 2500 行、或暂存里混进**别的会话声明在途**的文件都会被拦下；`install` 可装成 pre-commit 钩子（幂等，不覆盖非本工具的旧钩子）。声明落 `.workbuddy/session/claims.json`（已 gitignore）。
- 模糊指令（「把他清除」「优化一下」）先确认范围再动手。**「完全不要」通常指功能，不一定指「连回收/清理逻辑都不要」**——这种一念之差的边界，值得花一句话确认。

## 2. 验证先行，能自动跑的别靠推理
- **环境依赖型 flaky（本地端口 / 网络 / 时序）**：第一反应是「单跑验证」，不是读日志推理。一句话定论的事别串行等。
- **判断要不要采纳的大块改动**（如并行会话留下的几千行）：**并行挂上所有能自动验证的检查**（`npx vue-tsc --noEmit`、`npm run test`、`cargo test --all-targets -j 1`），同时派子代理做人工分析。谁先到都行，但别串行等。**注意 `--all-targets` 必须加 `-j 1`**：默认并行编译所有 bin+test 内存峰值高，会让 rustc 崩（真机 12-11：`gateway_smoke` rustc panic + 若干 crate 只有 .rmeta 无 .rlib，报「required in rlib format but not found」）；`-j 1` 串行编译可稳定跑完。**打包同理会爆**（真机 12-17：`tauri build` 并行编译 `wte_ws_serve`/`wte_sign`/`verify_gateway_fix` 等 bin，`rustc-LLVM ERROR: out of memory` → exit `0xc000001d`），`build-release.ps1` 已内置 `CARGO_BUILD_JOBS=1`。
- 提交前最少三关：`vue-tsc` 0 错误、vitest 全绿、`cargo test` 全绿。原先四个环境依赖型 flaky 已全部修复（2026-12-07/08：串行化 + 端口就绪等待 + 上游不可用跳过）：`gateway::video_api` 本地端口抢占、`commands::connectors` node 子进程并发争用、`tests::gateway_smoke` 外部免费模型 502/429、`plugin_runtime` 进程池 LRU 被跨模块真实 spawn 测试污染。
- **`#[ignore]` 必须带分类前缀**：`requires-net`（外网/免费池/本地网关）、`requires-toolchain`（真实编译器/node/npx/uv/引擎二进制）、`requires-local-ui`（本机软件/可见窗口/外部样本）、`manual-probe`（人工探针）、`stale`（不可复现待删）。门禁 `app/tests/ignored-taxonomy.spec.ts`；按类跑用 `app/scripts/run_ignored.ps1 -Category requires-net`（`-List` 只看清单，`stale` 只登记不执行）。
- **并行测试的两个根因锁**：`test_guard::toolchain()`（真实 g++/rustc）与 `test_guard::node()`（真实 node 子进程，含 `plugin_runtime::pool_test_guard()` 内联持锁）。凡新增「真起编译器 / 真起 node / 真强杀进程」的用例，必须拿对应锁；加锁顺序固定 `toolchain → node → pool`，否则 abort 用例的白名单强杀（含 `node.exe`）会在并行时打死后者的子进程（表现为「提前退出、stderr 为空」）。

## 2.5 Windows FFI 边界（硬性核对，防静默 bug）
- **长度/计数字段语义先查 MSDN**：调用 Win32 API 时，凡有 `cchName`/`lpcchName`/`cbData`/`len` 这类长度字段，**必须先核对它是「含终止 null」还是「不含」**（`RegEnumValueW`/`RegEnumKeyExW` 的 `cchName` 返回**不含**终止 null 的字符数）。**禁止凭记忆 ±1 猜测**——真机 12-11 就是 `name_len - 1` 误用，把 GUID 子键截掉 `}`、`DisplayName` 截成 `DisplayNam`，导致 `software_find` 对任何软件都返回「未安装」却毫无报错。
- **新增注册表/文件系统枚举必须配真机冒烟测试**：默认跑（`#[cfg(windows)]`，不依赖特定软件），断言「能枚举到条目 + 能读出关键字段」——这样「枚举/读值链路失效」这类静默 bug 当场被测试抓住，不靠人工记忆。参照 `computer_use_os.rs` 的 `software_find_reads_display_name`（默认跑）与 `software_find_live_coreldraw`（`#[ignore]` 本机特定软件验证）。

## 2.6 异步 IO / 文件操作工具约定（防冻结，借鉴 rustyfiles「永不冻结」模式）
- **文件/IO 类工具必须后台执行**：凡新增「拷贝/解压/批量重命名/打开素材包/大目录枚举」类工具，一律放后台线程（`tokio::spawn`/`thread`），**禁止**在主线程或命令处理线程做同步 IO——否则几千张图的素材包会把 UI / 桌面闭环冻结（参照 `docs/win32-ffi-patterns-rustyfiles-20261211.md`）。
- **四要素缺一不可**：①后台线程；②**分批进度回调**（够一批上屏一批，参照 rustyfiles `on_batch`，不攒全量）；③**可取消**（`CancellationToken`，每批检查 `cancelled()`）；④**缓冲复用**（`Vec::with_capacity`/`std::mem::replace`，避免每项分配）。
- **大目录枚举用批量 API**：`FindFirstFileExW` + `FIND_FIRST_EX_LARGE_FETCH`（配合 `FindNextFileW`），不要逐项 `std::fs` 读——批量 API 对十万文件级目录快一个量级。
- 判断「某工具要不要后台」：**只要可能 >1000 项或可能阻塞 >100ms，就必须后台**；纯读单个小文件/内存计算可同步。

## 3. 改了 A 就主动 grep 引用 A 的 B（文档漂移）
- 凡改动了统计口径（测试数 / 工具数 / IPC 数 / 版本号），主动核对 `docs/dashboard.html`、`docs/FEATURE_SUMMARY.md`、`app/src/data/qa-stats.json`。**dashboard.html 曾陈旧三周没人发现**，就是这么漂的。
- 删了某个工具/技能/命令，grep 全仓确认没有悬空引用（注册表、路由表、技能正文、文档）。
- **文档统计数字不手抄**：`docs/FEATURE_SUMMARY.md` / `docs/dashboard.html` 只写 `<!-- QA:key -->旧值<!-- /QA -->`（`#num` 千分位、`#k` 千位缩写），`npm run qa:stats` 就地回填；门禁 `app/tests/qa-doc-placeholders.spec.ts` 校验 key 真实存在且值与 `qa-stats.json` 一致。

## 4. 闭环交付的最后一公里主动接手
- 合并提交后**主动提议跑 `build-release.ps1` 出验签包**，不要等用户手动打包。agent 有签名链路完整上下文，出可测的包是交付的一部分。
- 删改了功能，主动提出配套的存量清理（老版本可能已把文件写到用户盘）。

## 5. 提交与文档习惯
- 提交信息用 `feat(scope)/fix(scope)/docs(scope): 中文描述`，正文分点写「改了什么 / 为什么 / 怎么验证」。
- 新增纯函数（可单测）优先，接线层薄。参考 `utils/streamLoopGuard.ts`（纯函数 + spec）与 `stores/devmode.ts`（接线）的分工。
- 判断「有用/无用」时用**完整性 / 死引用 / 调用点闭合**三把尺子；确认无用的整块删，别留空壳。
- **契约测试只锁行为**：断言只落在行为面——用户可见文案、导出符号/函数名、协议字段名、调用顺序；**禁止** `toContain("const xxx = ...")` 这类绑定实现内部局部变量名 / 控制流文本的写法（改名即红＝假失败，最后逼人把断言改松）。门禁 `app/tests/contract-test-hygiene.spec.ts` 按文件基线棘轮（只减不增），改干净一个就从 `BASELINE` 删一个；`not.toContain` 负断言不受限（改名后恒真，不会假失败）。

## 6. 本仓库的已知结构
- 前端 `app/src`（106 store / 96 组件 / 23 api 模块）；Rust `app/src-tauri/src`（163 `.rs`）。
- 工具注册表 `app/src/stores/toolRegistry.ts`（一个 `register()` 一个工具，风险分级 LOW/HIGH 决定是否弹黄卡）。
- 技能路由 `app/src/data/skillRoute.json`；意图判定 `stores/requirement.ts`；确定性交付锁 `stores/agent.ts`（`docDeliveryLocked`）。
- 内置技能清单在 `src-tauri/src/skills.rs`（`BUILTIN_SKILLS` 数组 + 逻辑），正文常量已拆到 `src-tauri/src/skills/builtin_docs.rs`（纯数据）；改正文注意数组长度与 `BUILTIN_SKILL_VERSION` 同步。

## 7. 外部技能「只取功能、不接入技能」的落地（2026-12-10）
对 5 个社区技能仓库（mattpocock/skills、obra/superpowers、ponytail、archify、Claude-BugHunter）只吸收**功能**，**不接入**任何技能仓库（不注册 repo3 市场候选、不 vendoring 进 repo2、不自动安装、无版本同步）：

- **mattpocock/skills**：平台 `eng` 子技能 `tdd/grilling/codebase-design/domain-modeling` 就是其**原文**（上游正统版），已同源吸收，无需重复。
- **obra/superpowers**：已被平台更严的 ECC 技能超越——`debugger`（科学方法/证据闭环/最小修复）、`verification-loop`（六相验证 + 目标验收），无需重复。
- **ponytail**（最小改动/YAGNI）：已作为 **agent-creed 第四条硬约束「最小改动」+ 反冗余门禁**（`anti-redundancy.spec.ts`）吸收，无需重复。
- **Claude-BugHunter**（LLM/AI 安全）：精华并入 `security-review` 技能（新增 §11 LLM/AI 功能安全：prompt injection 直接/间接、ASCII smuggling、tool-use 外传、system-prompt 泄露、OWASP LLM 2025 + Agentic ASI01–10、伪阳门「confabulation≠finding + run-twice」）。
- **archify**（图解交付 + 价值判定）：精华并入 `codebase-design` 技能（新增「Deliverable visualization & worth judgment」：交互 HTML 图解 / 架构诊断 / 一页式答案 / PR 走查 + value-cost-impact 判定）。

> 判定原则：重叠同源的**不重复**；平台已超越的**不降级**；真正缺口的**并入现有技能**（不新增技能条目、不碰 repo2/repo3 管道）。
