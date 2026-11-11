# 4 会话并行 · system prompt 分发模板（独立 worktree 版）

> 前提（发起人已确认）：
> - **4 会话各自独立 `git worktree`**，物理隔离——A 的未提交改动对 B 不可见，不存在"互相踩"问题。
> - 每会话从**同一 base commit** 检出**独立分支**。
> - 每会话只改自己矩阵列的文件；看到别人文件的问题**只写 comment 不直接改**。
> - 只 `git add <自己的文件>`、commit 只含本会话文件，不跑 `git add -A`、不 `git push`、不 `git rebase/reset --hard`。
> - **源码路径约定**：会话 prompt 里的路径相对 `app/` 目录（如 `src/components/code/CodePreview.vue` = `app/src/components/code/CodePreview.vue`）；git 命令里的路径带 `app/` 前缀（git 根 = 项目根）。

---

## 0 · 开跑前 checklist（负责人串行执行，做完才分发）

### C1 · 核实路径 —— ✅ 已实测确认

```bash
ls app/src/components/code/CodePreview.vue    # 存在（在 code/ 子目录）
ls app/src/components/trace/TraceTimeline.vue # 存在
```
**结论**：模板路径正确。`code/`、`trace/` 子目录都真实存在；**根下的 `src/components/CodePreview.vue` 不存在**，是错误路径，勿用。

### C2 · 在主工作树把未提交增量拆 commit（顺序执行）

```bash
git add app/src-tauri/Cargo.toml app/src-tauri/src/ && git commit -m "fix(runtime): 插件运行时/命令未提交增量"
git add app/src-tauri/plugins/ && git commit -m "feat(plugins): 官方示例 + 压测插件（linter/ollama/stress/skill）"
git add app/src/components/trace/TraceTimeline.vue && git commit -m "fix(trace): listener race guard"
git add app/src/components/code/CodePreview.vue && git commit -m "feat(code): full-load button state"
git status   # 期望只剩 ?? docs/parallel-4-session-prompts.md（模板本身，可最后提交）
git rev-parse HEAD   # 记下 BASE，4 个 worktree 都从它检出
```

### C3 · plugins/ 必须 commit（否则会话 3 的 cargo test 会挂）

- `app/src-tauri/plugins/` 下**只有 `provider-web-rpa` 被 git 跟踪**；`linter-win32/`、`provider-ollama/`、`provider-stress-test/`、`skill-gourmet-ui/` 都是**未跟踪（`??`）**。
- **未跟踪文件不会进入新 worktree**。会话 3 的 `cargo test` 含 `builtin_plugins_all_seeded`（内置种子多插件测试），依赖这些插件文件 → **不 commit，worktree 里测试必挂**。
- 所以 C2 的 `git add app/src-tauri/plugins/` 是**必需步骤**，不是可选项。

### C4 · 开 4 个 worktree，同基点

```bash
BASE=$(git rev-parse HEAD)   # 用 C2 记下的 HEAD
git worktree add ../wte-task1 -b feat/trace $BASE
git worktree add ../wte-task2 -b feat/code $BASE
git worktree add ../wte-task3 -b feat/plugin-trace $BASE
git worktree add ../wte-task4 -b feat/verify $BASE
```

**判定标准**：`git status` 干净（仅剩模板 `??`）、`BASE` 已记下、4 个 worktree 从同一 commit 检出、plugins/ 已进历史。

---

## 会话 1 · TraceTimeline 补丁

```
你负责 TraceTimeline 补丁（会话 1/4，独立 worktree 中）。
只改 app/src/components/trace/TraceTimeline.vue。
不读也不改 src-tauri/ 和 app/src/components/code/CodePreview.vue。

所有权：独占可写 TraceTimeline.vue；禁止触碰其余一切，尤其 Rust。
隔离：独立 git worktree；只 commit 本文件，不跑 git add -A，不 reset/checkout 整树。
基线：worktree 已从包含增量的 BASE 检出，直接基于当前版本改。
验收：npx vue-tsc --noEmit 0 错误；npx vite build 成功；只 git add 本文件，
      commit msg 形如 fix(trace): guard listener race。
```

## 会话 2 · CodePreview 补丁

```
你负责 CodePreview 补丁（会话 2/4，独立 worktree 中）。
只改 app/src/components/code/CodePreview.vue（在 code/ 子目录，已实测确认）。
不读也不改 src-tauri/ 和 app/src/components/trace/ 目录。

必备项（已定稿，勿丢）：大文件>2000 行 → resolveEditorValue 截断前 2000 行 + 只读(readOnly)
+ largeFileOptimizations + maxTokenizationLineLength 20000 + renderValidationDecorations off + wordWrap off；
「📄 加载全文」点击后变「✓ 已加载全文」+ 按钮禁用(:disabled=showFull) + loadFull 幂等护栏(showFull 早返回)；
行数千分位 toLocaleString()；保存拦截 !loadedFull && isTruncated（防截断写盘）。

所有权：独占可写 code/CodePreview.vue；禁止触碰其余一切。
隔离：独立 git worktree；只 commit 本文件，不跑 git add -A，不 reset/checkout 整树。
基线：worktree 已从包含增量的 BASE 检出，直接基于当前版本改。
验收：npx vue-tsc --noEmit 0 错误；npx vite build 成功；只 git add 本文件，
      commit msg 形如 feat(code): full-load button state。
```

## 会话 3 · Rust plugin://trace

```
你负责 Rust 侧 plugin://trace 事件发射（会话 3/4，独立 worktree 中）。
只改 src-tauri/ 下相关文件（plugin_runtime.rs / commands/plugins.rs / lib.rs 的 emit 调用点）。
前端契约已冻结，不要把前端文件复制进来或改动；不读不改 app/src/components/**。

所有权：独占可写 src-tauri/ 相关文件；禁止触碰 app/src/components/**。
隔离：独立 git worktree；只 commit 本会话文件，不跑 git add -A。
验收（纯后端口径）：cargo check + cargo test 通过（**既有 368 用例不回归**）；用 cargo test 里的捕获型 sink 或 console 日志
      确认 plugin://trace 事件已发出、payload 字段符合契约。
      ⚠️ 前端渲染验证归会话 4 的串行验收，会话 3 不碰前端、不验证渲染。
硬依赖是契约冻结（启动前已给），不是会话 1 的代码——不卡在"等 1"。

权限模型两待办（已确认归本会话）：
- 网关内建 permissions 执行点（白名单约束 exe 形态）
- 契约补 permissions.listen

payload（契约冻结版，勿改）：
{ stepId?, action, icon?, status: "running"|"success"|"failed", durationMs?, error?, pluginId? }
→ app.emit("plugin://trace", payload)
⚠️ status 只接受 running/success/failed 三值，其他值按异常处理（勿传 "done"）。
```

## 会话 4 · 验收准备（非真并行）

```
你负责验收准备（会话 4/4，非功能任务，独立 worktree 中）。
只写 docs/ 下的验收清单 + 假事件脚本（手动 emit plugin://trace 的命令/Rust 片段）+ 回滚方案。
不修改任何 .vue 或 .rs 源文件。

所有权：独占可写 docs/ 下新建的清单/脚本；禁止触碰所有源码文件。
隔离：独立 git worktree；只 commit 本会话文件，不跑 git add -A。
注意：任务4 不是真并行——真正验收等会话1/2/3 合入后串行跑。你现在只做准备：
写 checklist、写手动 emit 假事件的命令/Rust 片段、写好回滚方案。
```

---

## 合并顺序（独立 worktree，负责人串行执行）

```
1. 合 feat/trace → main（独立文件，无冲突）
2. 合 feat/code → main（独立文件，无冲突）
3. 合 feat/plugin-trace → main（Rust 侧，合入后需重跑 cargo test 确认）
4. 跑会话 4 的验收清单（此时 1/2/3 全在 main）
冲突处理：哪个会话的文件冲突，由该会话负责人解决，不跨会话代改。
```

---

## 权限模型两条待办（已确认归会话 3）

- **网关内建 `permissions` 执行点**（白名单约束 exe 形态）
- **契约补 `permissions.listen`**
- **已确认**：归**会话 3**（同为 Rust/契约层），会话 3 prompt 已加「权限模型两待办」段，避免再开一个会话踩 src-tauri/。

---

## 极简版 Prompt（每条 ≤5 行，保留三条硬约束）

**会话 1**
```
只改 app/src/components/trace/TraceTimeline.vue。不碰 src-tauri/ 和 code/CodePreview.vue。
独立 worktree；只 commit 本文件，不 git add -A。
验收：vue-tsc 0 错误 + vite build 成功。
```

**会话 2**
```
只改 app/src/components/code/CodePreview.vue。不碰 src-tauri/ 和 trace/。
独立 worktree；只 commit 本文件，不 git add -A。
验收：vue-tsc 0 错误 + vite build 成功。
```

**会话 3**
```
只改 src-tauri/。不读不改 app/src/components/**。
独立 worktree；只 commit 本会话文件，不 git add -A。
验收：cargo check + cargo test 通过；用捕获型 sink/console 日志确认 plugin://trace 已发出。
不验证前端渲染（归会话 4）。
```

**会话 4**
```
只写 docs/ 下的验收清单 + 假事件脚本 + 回滚方案。不修改任何 .vue/.rs。
独立 worktree；只 commit 本会话文件，不 git add -A。
本会话只做准备，真验收等 1/2/3 合入后串行跑。
```

---

## 已确认决策（发起人拍板）

1. **工作树**：✅ 独立 git worktree（每会话独立 checkout + 独立分支，物理隔离）。
2. **任务 4**：✅ 验收准备（清单 + 假事件脚本 + 回滚），非第 4 个功能任务；真验收等 1/2/3 合入后串行跑。
3. **payload**：✅ 已是冻结版（`stepId?/action/icon?/status/durationMs?/error?/pluginId?`）；补 `status` 三值约束（running/success/failed）。
