# 代码审计报告

审计对象：`agents/fusion-core` 全部源码（10 个 `.mjs` + 3 个测试脚本）。
方法：逐文件读实现，对每个可疑点先写断言复现，确认是真缺陷才改；改完补对应回归测试。

结果：**发现 22 处缺陷，22 处已修，0 处遗留争议**。自测从 18 项扩到 27 项，全绿。
另列 6 条已知残留风险（需要你拍板，不在本次改动范围）。

---

## P0 致命（会造成数据丢失、功能全废、进程崩溃、会话坏死）

### 1. `/clear` 命令完全失效

- **现象**：REPL 输入 `/clear` 提示"已清空"，但上下文一条没少，反而多了一条摘要。
- **根因**：`memory.mjs` 用 `this.#messages.slice(-keepRecent)` 取尾段。`keepRecent=0` 时 `slice(-0)` 等价于 `slice(0)`，返回**整个数组**，于是头段=全部、尾段=全部，清空后消息数反而从 N 变成 N+1。
- **修法**：`keepRecent > 0 ? slice(-keep) : []`，头段按 `length - tail.length` 算。
- **回归**：自测「上下文清空：keepRecent=0 只留摘要条」。

### 2. 真摘要永不生效

- **现象**：`compact()` 报告 `summarized: true`，但摘要内容永远是 `[上下文已压缩：折叠了 N 条早期消息]`，模型从没被调用。
- **根因**：`kernel.mjs` 往会话对象上挂 `session.memory.__summarizer = fn`，而 `SessionMemory` 用的是私有字段 `#summarizer`，只有构造参数能赋值。`__summarizer` 是个没人读的普通属性。
- **修法**：`SessionMemory` 增加 `setSummarizer(fn)`，内核改走 setter。
- **回归**：自测「压缩：注入的摘要器真正生效」（用假模型返回固定摘要串验证真被调用）。
- 这个洞原先测不出来，因为旧断言只查 `summarized===true` 和消息条数——两者在降级分支下也成立。

### 3. HTTP 畸形请求行直接杀进程

- **现象**：客户端发一行非法 URL（如 `GET http://[::1 HTTP/1.1`），Node 进程整体退出，服务全挂。
- **根因**：`new URL(req.url, ...)` 写在 `try` 之外。`createServer(async (req,res)=>{...})` 里抛出的 rejection 没有任何人 catch，Node 15+ 默认按致命错误处理。
- **修法**：URL 解析移入 `try`，异常走 500 响应；`origin` 提升为模块级变量供 catch 使用。
- **回归**：端到端脚本用 `TcpClient` 发畸形请求行，随后 `/health` 仍可用（实测 PASS）。

### 4. 中止回合留下"孤儿 tool_calls"，会话从此坏死

- **现象**：回合在两批工具调用之间被 abort 后，下一次发消息必然 400，且此后该会话每条都 400。
- **根因**：`for (const tc of res.toolCalls) { if (aborted) break; ... }`。已经写进记忆的 assistant 消息带着 N 个 `tool_calls`，但只补了前 k 个 tool 响应就 `break`。OpenAI 协议硬性要求**每个 tool_call 都有对应回复**，缺一个就整条拒绝。
- **修法**：中止分支不再 `break`，而是给剩余每个调用补一条 `{role:'tool', tool_call_id, content:'回合已中止，未执行'}`，`continue` 走完。
- **回归**：自测「中止：未执行的工具调用补位，协议保持完整」——断言 `tool_calls` 数量与 `tool` 回复数量严格相等，且 id 一一对应。

---

## P1 高（会静默丢数据、撑爆上下文、护栏失效）

### 5. 持久 KV 并发 load 互相覆盖

- **根因**：`load()` 用 `if (this.#data) return` 做缓存，但首次并发两个调用时 `#data` 还是 null，两边都去读盘、都赋值。文件不存在时各自造一个空对象，后完成的那个把先进程写入的数据顶掉。
- **修法**：加 `#loading` Promise 缓存，并发只读一次盘。
- **回归**：自测「DiskStore：并发 load 只读一次、不互相覆盖」（断言两次 load 返回同一对象引用）。

### 6. flush 写失败后数据永不再落盘

- **根因**：`flush()` 第一行就 `this.#dirty = false`，之后才 `mkdir/writeFile/rename`。任一步失败，脏标已经清了，定时器也不再调度——数据静默消失。
- **修法**：只在写成功后清脏标；失败保留 `#dirty`，等下次 `set` 或定时器重试（不无限重试）。同时加 `#flushing`/`#pending` 防止同一实例并发写同一临时文件，临时文件名带 pid。

### 7. 目录列举没有条目上限

- **现象**：`fs_list` 递归扫到 `node_modules` 这类目录，一次返回几万条 JSON，直接把模型上下文打爆。
- **修法**：`maxItems`（默认 1200，上限 5000），超出即停并返回 `truncated: true`；schema 同步暴露该参数。
- **回归**：自测「fs_list：条目上限生效并标记截断」。

### 8. 二进制文件被当文本读

- **现象**：`fs_read` 读 `.png/.dll` 返回一坨乱码，既无用又占上下文。
- **修法**：`looksBinary()` 判前 4096 字节（出现 NUL 或控制字符占比 >10%），命中则返回 `binary: true` 与一句说明，不吐正文。

### 9. 子代理递归护栏形同虚设（实测把栈打爆）

- **现象**：测「嵌套 spawn」时 spawner 被递归调用 **2563 次**后 `RangeError: Maximum call stack size exceeded`。
- **根因**：护栏写在内核的 `#runSubAgent` 里，而 `setSpawner()` 是可替换的——平台换一个 spawner，护栏就被整个绕开。且深度靠调用方传参，嵌套时永远是默认值。
- **修法**：护栏移到 `AgentRegistry.spawn`（唯一入口），用 `AsyncLocalStorage` 沿调用链记录真实深度，`depth > maxDepth` 直接抛。内核不再做重复判断。
- **回归**：自测「子代理：嵌套递归被深度上限拦截」（故意换成自杀式 spawner，断言最多 2 层）。

### 10. 规则接入把小模型上下文撑爆（本次改动引入的回归，已修）

- **现象**：接上 `rules/` 后真模型首跑报 `request (4348 tokens) exceeds the available context size (4096 tokens)`。
- **根因**：8 份规则全文 15 KB 一次性塞进系统提示；Ollama 默认 `num_ctx` 只有 4096。
- **修法**：① 规则按重要性排序、**整份**累加到 `maxRulesChars`（默认 2400）即停，不切半条规则；② Ollama 请求显式 `options.num_ctx = 8192`。
- **回归**：真模型复测通过（2 步 / 1 次工具调用 / 输入 3981 tokens）。

---

## P2 中（正确性、安全面、可观测性）

| # | 缺陷 | 修法 |
|---|---|---|
| 11 | HTTP 会话表双键：同一个会话同时以「调用方 id」和「真实 id」写进 `sessions`，`/health` 的 `sessions` 计数翻倍（实测 2） | 拆成 `sessions`（真实 id）+ `aliases`（调用方 id → 真实 id），实测计数回到 1 |
| 12 | 事件日志持有 `payload` 引用，环形 800 条会长期扣着工具结果这类大对象 | 日志改存摘要（≤200 字符或 `[object N chars]`） |
| 13 | `prompt.mjs` 的 `priority` 是死字段：注释说"按 priority 裁"，实现是先到先得 | 组装前按 `priority` 升序排序，自定义节顺序不再影响裁断结果 |
| 14 | HTTP 默认回 `access-control-allow-origin: *`，任意网页都能打本地内核（CSRF 面） | 默认不发 CORS 头（JSON 请求必过预检，预检失败浏览器发不出去）；需要时显式 `--allow-origin` |
| 15 | HTTP 无鉴权，暴露在 127.0.0.1 也不安全 | 加 `--token` / `FUSION_TOKEN`，支持 `x-fusion-token` 与 Bearer |
| 16 | `SkillRouter.match()` 结果里带 `_candidates`（内部绝对路径），经 `services()` 泄漏给平台侧 | 只回 `{id,name,description,binding,category,score}` |
| 17 | CLI/HTTP 技能索引候选路径仍指向一个已被删除的外部索引目录，是死路径 | 只留 `skills/index.json` 与同目录 `skills-index.json` |
| 18 | REPL `/exit` 直接 `process.exit(0)`，200ms 定时写入的 KV 丢数据 | 退出前 `await store.flush()`；非 `/exit` 路径也补一次 flush |
| 19 | `ollama` 后端没给模型名时默认套用云端模型名 → 404，报错难懂 | ollama 未给模型名直接抛「需要指定模型名」 |
| 20 | 模型请求超时表现为 `This operation was aborted`，看不出是超时 | 捕 `AbortError` 包装成「模型请求超时（Nms）」 |
| 21 | `stripFrontmatter` 不剥 BOM，带 BOM 的 SKILL.md 会把 frontmatter 漏进提示 | 先 `replace(/^\uFEFF/)` |
| 22 | `204` 响应带 body；`OPTIONS` 回 `{}` 违反语义 | 204 只写头不写体 |
| 23 | `skills.stats()` 局部变量 `byBinding` 与字段 `binding` 命名不一致 | 保留（对外键名清晰），已在代码注释标注 |
| 24 | `userProfile` 式内部路径（非本次）：`model.mjs` 两条语句挤一行 | 拆行 |

> 备注：上表 23/24 属命名与格式级，不构成功能缺陷，列出来是为了说明"看过"，不是当 bug 修。

---

## 已验证无法复现 / 判定为非缺陷的疑点

| 疑点 | 结论 |
|---|---|
| `emitSync` 只取最后一个 handler 的返回值 | 设计如此（纯查询类事件），`once` 包装也会正常解除，不改 |
| `Registry.register` 覆盖同名类型不报错 | 有意允许覆盖子代理类型定义，与工具注册（禁止重名）取舍不同 |
| `bus.onAny` 单槽覆盖 | trace 场景只需一个订阅者；多订阅用 `on()` 逐个挂，不改 |

---

## 已知残留风险（未修，需决策）

0. ~~**符号链接可绕出工作区**~~ → **已修（三档）**：`resolveInside` 改为 async，先字符串判定，再跟随真实落点（`realTargetOf` 取最近已存在祖先的 realpath 再拼回剩余段，解决"写新文件时目标不存在导致 realpath 失败"）。档位由 `permissionMode` 决定：`strict` 抛 `NEED_APPROVAL` 交给权限门问用户、批准后带 `allowLinkOutside` 重跑一次；`auto` 自动拒；`loose` 跳过判定。回归测试真建 junction 指向区外，覆盖五个分支（自动拒 / 宽放行 / 严两次询问批准 / 严不批 / 严无回调）。顺带修掉同一处改动带出的回归：工作区目录还不存在时用"root 也走同一套最近祖先算法"，否则首次写入会被误判越界。
1. **持久 KV 无跨进程锁**：两个进程共用同一个 `dataDir` 会互相覆盖最后一次写入。要做就得加文件锁或换 SQLite。
2. **模型请求无重试/退避**：5xx 或网络抖动直接判回合失败。加一次指数退避重试成本很低，但会改变 `turn.error` 的语义。
3. **工具调用串行执行**：多个无依赖的 tool call 也一个一个跑。并行化收益明显，但要处理审计与权限门的并发语义。
4. **无 token 级流式**：SSE 只推内核事件（`turn.step`/`tool.call`），不推模型增量 token，长回答要等整块。
5. **HTTP 无速率限制**：本地单机场景够用，暴露到局域网前必须补。

---

## 附：改动清单

```
src/memory.mjs    load 并发缓存 / flush 原子性 / setSummarizer / compact 清空修正 / textOf
src/kernel.mjs    rules 装载与预算 / context 时间戳固定 / 中止补位 / setSummarizer / facts 服务
src/tools.mjs     fs_list 上限 / fs_read 二进制与上限 / fs_write 入参校验
                  沙箱改 async realpath 二层判定 / permissionMode 三档 / NEED_APPROVAL 升级授权
src/prompt.mjs    按 priority 排序
src/bus.mjs       日志只存摘要
src/skills.mjs    match 去内部字段 / BOM / maxChars 保护
src/model.mjs     ollama num_ctx 与缺模型名报错 / 超时包装 / 拆行
src/agents.mjs    递归护栏移到 spawn + AsyncLocalStorage
cli.mjs           死路径清理 / /exit flush / /facts 命令 / 用法文案
server.mjs        URL 解析入 try / sessions+aliases / CORS 与 token / facts 端点 / 204 / SSE 断开保护
test/smoke.mjs    18 → 27 项（新增 9 项全部针对上述缺陷）
```

## 附二：人机交互与消息游标（新增能力，非缺陷修复）

```
src/interaction.mjs   四原语（ask/confirm/authorize/takeover）× 六态结果；授权下沉校验；超时=跳过
src/stream.mjs        序号单调去重；洞不跳；补页非前进报错；快照换端
src/kernel.mjs        挂载交互层，services() 增 user.* 七个方法
cli.mjs               REPL 内置终端桥（pendingAnswer 占位，避免答案被当新任务）
server.mjs            交互挂起队列 + pending/answer 端点；超时取内核与服务端更短者
test/smoke.mjs        29 → 36 项（交互 6 项 + 游标 2 项）
test/http-interact.mjs 3 项真进程端到端（挂起→取走→回答→返回 / 超时 / 404）
```

本轮实测修掉的一个新坑：服务端配 `--interact-timeout 2` 却被内核传下来的 10 分钟上限覆盖，
"没人答"真的挂 2 分钟不起作用。改为两端超时取更短者。
