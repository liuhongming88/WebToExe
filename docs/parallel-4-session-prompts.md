# 4 会话并行 · system prompt 分发模板（独立 worktree 版）

> 前提（发起人已确认）：
> - **4 会话各自独立 `git worktree`**，物理隔离——A 的未提交改动对 B 不可见，不存在"互相踩"问题。
> - 每会话从**同一 base commit** 检出**独立分支**。
> - 每会话只改自己矩阵列的文件；看到别人文件的问题**只写 comment 不直接改**。
> - 只 `git add <自己的文件>`、commit 只含本会话文件，不跑 `git add -A`、不 `git push`、不 `git rebase/reset --hard`。
> - **源码路径约定**：会话 prompt 里的路径相对 `app/` 目录（如 `src/components/code/CodePreview.vue` = `app/src/components/code/CodePreview.vue`）；git 命令里的路径带 `app/` 前缀（git 根 = 项目根）。
> - **BASE 锚点（不变式；模板内不写任何会变的状态——HEAD 值、M 清单、ahead 数一律不写）**：
>   - 4 个 worktree 钉在 `1589074`；会话开工前以**各自 worktree** 的 `git rev-parse HEAD == 1589074` 为准，
>     **不看 main HEAD**（main 会因文档提交前进，与 worktree 基线无关）。
>   - 前序增量已全量落库：`95d98fc`（Rust 看门狗 30s/200MB + plugin://trace 链路）、`cc7ebcb`（两个 .vue）、
>     `68c31f0`（内置插件源文件）、`7c00a73`（contract 错误码语义）。⚠️ `95d98fc` 的 message 是旧文案，
>     **实际代码已拆分**：超时=`PLUGIN_RPC_TIMEOUT`、内存=`PLUGIN_RESOURCE_EXCEEDED`（按码区分，不得合并）。
>   - `cargo test --lib` 实测基线：**372 total / 368 passed / 0 failed / 4 ignored**（会话 3 验收下限 ≥368）。

---

## 0 · 开跑前 checklist（负责人串行执行，做完才分发）

### C1 · 核实路径 —— ✅ 已实测确认

```bash
ls app/src/components/code/CodePreview.vue    # 存在（在 code/ 子目录）
ls app/src/components/trace/TraceTimeline.vue # 存在
```
**结论**：模板路径正确。`code/`、`trace/` 子目录都真实存在；**根下的 `src/components/CodePreview.vue` 不存在**，是错误路径，勿用。
**cwd 基准**：会话在 **worktree 根**下执行，所有源码路径统一 `app/` 前缀（`app/src/components/...`、`app/src-tauri/...`），Rust 命令在 `cd app/src-tauri` 下跑。根下 `src/` 只含 main.cpp，不是前端组件目录——勿用无 `app/` 前缀的路径。

### C2 · 确认基线已就绪（不重写历史、不重复提交）

前序增量**已全部落库**（95d98fc / cc7ebcb / 68c31f0 / 7c00a73），无需再拆 commit、无需补提交 plugins/ 或 contract。

```bash
# ① 确认历史包含这些 commit（只读校验，不重写）
git log --oneline -6   # 应见 1589074 / 7c00a73 / 68c31f0 / cc7ebcb / 95d98fc / 10aaf7f

# ② 模板文档入库（4 个 worktree 都要看它；仅作分发参考，不参与任务，会话 4 不负责它）
git add docs/parallel-4-session-prompts.md
git commit -m "docs(parallel): 4 会话并行 system prompt 分发模板（独立 worktree 版，cwd=worktree根）"

git status   # 必须干净（无任何 M / ??）
git rev-parse HEAD   # 记下最终 BASE，4 个 worktree 都从它检出
```

### C3 · plugins/ 已确认提交（68c31f0），无需动作

- `app/src-tauri/plugins/` 下 4 个新插件（linter/ollama/stress/skill）**已随 `68c31f0` 提交**（实测确认）。
- 内置种子测试 `builtin_plugins_all_seeded` 依赖这些文件，现已进历史 → worktree 检出即含，`cargo test` 不挂。
- **无需任何 git 动作**；仅确认 `git log --oneline -1 68c31f0` 存在即可。

### C4 · 开 4 个 worktree，同基点

```bash
BASE=$(git rev-parse HEAD)   # 用 C2 记下的 HEAD
git worktree add ../wte-task1 -b feat/trace $BASE
git worktree add ../wte-task2 -b feat/code $BASE
git worktree add ../wte-task3 -b feat/plugin-trace $BASE
git worktree add ../wte-task4 -b feat/verify $BASE
```

**判定标准**：`git status` 干净（无任何 M / ??）、`BASE` 已记下、4 个 worktree 从同一 commit 检出、plugins/ 与 contract 均已进历史。

---

## 会话 1 · TraceTimeline 补丁

```
你负责 TraceTimeline 补丁（会话 1/4，独立 worktree 中）。
只改 app/src/components/trace/TraceTimeline.vue。
不读也不改 app/src-tauri/ 和 app/src/components/code/CodePreview.vue。
⚠️ 依赖前置：worktree 全新检出无 node_modules，先 `cd app && npm install` 再动工（不装 vue-tsc 必误报）。
基线锚点：commit = `1589074`；开工前 `git rev-parse HEAD` 应 == `1589074`，不等就停下回报，勿自行重建。

所有权：独占可写 TraceTimeline.vue；禁止触碰其余一切，尤其 Rust。
隔离：独立 git worktree；只 commit 本文件，不跑 git add -A，不 reset/checkout 整树。
基线：worktree 已从包含增量的 BASE 检出，直接基于当前版本改。
      若看不到既有「空态两态化 / 竞态加固 / 100 条上限」，说明检出错，停下来回报，不要自行重写。
验收：npx vue-tsc --noEmit 0 错误；npx vite build 成功；只 git add 本文件，
      commit msg 形如 fix(trace): guard listener race。
```

## 会话 2 · CodePreview 补丁

```
你负责 CodePreview 补丁（会话 2/4，独立 worktree 中）。
只改 app/src/components/code/CodePreview.vue（在 code/ 子目录，已实测确认）。
不读也不改 app/src-tauri/ 和 app/src/components/trace/ 目录。
⚠️ 依赖前置：worktree 全新检出无 node_modules，先 `cd app && npm install` 再动工（不装 vue-tsc 必误报）。
基线锚点：commit = `1589074`；开工前 `git rev-parse HEAD` 应 == `1589074`，不等就停下回报，勿自行重建。

必备项（已定稿，勿丢）：大文件>2000 行 → resolveEditorValue 截断前 2000 行 + 只读(readOnly)
+ largeFileOptimizations + maxTokenizationLineLength 20000 + renderValidationDecorations off + wordWrap off；
「📄 加载全文」点击后变「✓ 已加载全文」+ 按钮禁用(:disabled=showFull) + loadFull 幂等护栏(showFull 早返回)；
行数千分位 toLocaleString()；保存拦截 !loadedFull && isTruncated（防截断写盘）。

所有权：独占可写 code/CodePreview.vue；禁止触碰其余一切。
隔离：独立 git worktree；只 commit 本文件，不跑 git add -A，不 reset/checkout 整树。
基线：worktree 已从包含增量的 BASE 检出，直接基于当前版本改。
      若看不到既有「大文件只读 / 保存拦截 / 千分位」，说明检出错，停下来回报，不要自行重写。
验收：npx vue-tsc --noEmit 0 错误；npx vite build 成功；只 git add 本文件，
      commit msg 形如 feat(code): full-load button state。
```

## 会话 3 · Rust plugin://trace

```
你负责 Rust 侧 plugin://trace 事件发射（会话 3/4，独立 worktree 中）。
cwd = worktree 根；Rust 命令在 cd app/src-tauri 下跑。
只改 app/src-tauri/ 下相关文件（plugin_runtime.rs / commands/plugins.rs / lib.rs 的 emit 调用点）。
前端契约已冻结，不要把前端文件复制进来或改动；不读不改 app/src/components/**。
⚠️ 依赖前置：`cd app/src-tauri && cargo build`，首编耗时数分钟属正常（worktree 无 target 缓存）；
   编译挂先查依赖/基线，不是代码问题。
基线锚点：commit = `1589074`；开工前 `git rev-parse HEAD` 应 == `1589074`，不等就停下回报。

所有权：独占可写 app/src-tauri/ 相关文件；禁止触碰 app/src/components/**。
隔离：独立 git worktree；只 commit 本会话文件，不跑 git add -A。
验收（纯后端口径，不碰前端）：cargo check 0 error + cargo test --lib **≥368 passed / 0 failed**
      （实测基线 372 total / 368 passed / 0 failed / 4 ignored；跑出低于 368 说明有回归，停下来查，不要当"通过了"）。
      用 cargo test 里的捕获型 sink 或 console 日志确认 plugin://trace 事件已发出、payload 字段逐字符合契约。
      ⚠️ 前端渲染验证归会话 4 的串行验收，会话 3 不碰前端、不验证渲染。
硬依赖是契约冻结（启动前已给），不是会话 1 的代码——不卡在"等 1"。

payload（契约冻结版，勿改）：
{ stepId?, action, icon?, status: "running"|"success"|"failed", durationMs?, error?, pluginId? }
→ app.emit("plugin://trace", payload)
⚠️ status 只接受 running/success/failed 三值，其他值按异常处理（勿传 "done"）。
```

## 会话 4 · 验收准备（非真并行）

```
你负责验收准备（会话 4/4，非功能任务，独立 worktree 中）。
只写 docs/ 下的验收清单 + 假事件脚本（手动 emit plugin://trace 的命令/Rust 片段）+ 回滚方案。
不修改任何 .vue 或 .rs 源文件；docs/parallel-4-session-prompts.md 只作分发参考，你不负责它。
⚠️ 依赖前置：无需（只写 docs/ 文档，不编译不测试）。
基线锚点：commit = `1589074`；开工前 `git rev-parse HEAD` 应 == `1589074`，不等就停下回报。

所有权：独占可写 docs/ 下新建的清单/脚本；禁止触碰所有源码文件。
隔离：独立 git worktree；只 commit 本会话文件，不跑 git add -A。
注意：任务4 不是真并行——真正验收等会话1/2/3 合入后串行跑。你现在只做准备：
写 checklist、写手动 emit 假事件的命令/Rust 片段、写好回滚方案。
验收清单要点（端到端，勿重测已过的单元测试）：
- 死循环插件 mode=loop → 30s 后宿主 kill 并回 **PLUGIN_RPC_TIMEOUT**（响应超时，非 RESOURCE_EXCEEDED），
  plugin://stream 无 done 终态、前端 TraceTimeline 显失败态。
  （不是重测 watchdog_timeout_emits_no_done_terminal 单元测试——那个已过。）
- 真实前端 TraceTimeline + 真实 Rust emit + 压测插件触发的完整链路。
- plugin://trace 事件名与 payload 字段与契约逐字一致；双引擎降级(provider-web-rpa/webchat)仍在。
```

---

## 合并顺序（独立 worktree，负责人串行执行）

```
1. 合 feat/trace → main（独立文件，无冲突）
2. 合 feat/code → main（独立文件，无冲突）
3. 合 feat/plugin-trace → main（Rust 侧，合入后需重跑 cargo test --lib 确认 **≥368 passed / 0 failed** 不回归）
4. 跑会话 4 的验收清单（此时 1/2/3 全在 main）
冲突处理：哪个会话的文件冲突，由该会话负责人解决，不跨会话代改。
```

---

## 权限模型两条待办（后端线建议单列，待发起人/主脑最终确认）

- **网关内建 `permissions` 执行点**（白名单约束 exe 形态）
- **契约补 `permissions.listen`**
- **状态：后端线建议单列（独立后置任务），但尚未获发起人/主脑最终拍板**。理由（后端线提出）：① 会话 3 已超载（plugin://trace 发射 + 契约对齐）；② 权限模型跨 exe/DSH 两形态，非 src-tauri/ 单侧能覆盖；③ 不阻塞主链——1/2/3 合入验收的是 trace 三态，权限模型可后置。若赶插件形态上线，再回退塞会话 3 并砍其部分任务。

---

## 极简版 Prompt（每条 ≤5 行，保留三条硬约束）

**会话 1**
```
只改 app/src/components/trace/TraceTimeline.vue。不碰 app/src-tauri/ 和 code/CodePreview.vue。
独立 worktree；只 commit 本文件，不 git add -A。
验收：vue-tsc 0 错误 + vite build 成功。
```

**会话 2**
```
只改 app/src/components/code/CodePreview.vue。不碰 app/src-tauri/ 和 trace/。
独立 worktree；只 commit 本文件，不 git add -A。
验收：vue-tsc 0 错误 + vite build 成功。
```

**会话 3**
```
只改 app/src-tauri/。不读不改 app/src/components/**。
独立 worktree；只 commit 本会话文件，不 git add -A。
验收：cargo check + cargo test 通过；用捕获型 sink/console 日志确认 plugin://trace 已发出。
不验证前端渲染（归会话 4）。
```

**会话 4**
```
只写 docs/ 下的验收清单 + 假事件脚本 + 回滚方案。不修改任何 .vue/.rs。
独立 worktree；只 commit 本会话文件，不 git add -A。
本会话只做准备，真验收等 1/2/3 合入后串行跑。
错误码验收判据：超时→PLUGIN_RPC_TIMEOUT / 内存→PLUGIN_RESOURCE_EXCEEDED；压测 mode=loop 触发 RPC_TIMEOUT；勿以 95d98fc message 为准。
```

---

## 已确认决策（发起人拍板）

1. **工作树**：✅ 独立 git worktree（每会话独立 checkout + 独立分支，物理隔离）。
2. **任务 4**：✅ 验收准备（清单 + 假事件脚本 + 回滚），非第 4 个功能任务；真验收等 1/2/3 合入后串行跑。
3. **payload**：✅ 已是冻结版（`stepId?/action/icon?/status/durationMs?/error?/pluginId?`）；补 `status` 三值约束（running/success/failed）。
4. **权限两条待办**：⚠️ **后端线建议单列，待发起人/主脑最终确认**（尚未拍板，勿当已定）。
5. **基线**：✅ 前序增量已在 95d98fc/cc7ebcb/68c31f0/7c00a73 全量落库；BASE = C2 提交模板文档后 `git rev-parse HEAD`。
