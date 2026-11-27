# fusion-core — 总控 Agent 内核

把本机三家智能助手（Trae CN / Qoder CN / WorkBuddy）的 **Agent 运行时机理**熔成一套可独立运行、可挂任意模型、可给任意平台当总控的内核。

不是提示词包，是可执行的回合循环。零依赖，只需 Node ≥ 20。

```
node test/smoke.mjs              # 17 项自测，全绿（mock，不需要模型）
node test/live-ollama.mjs        # 真模型工具回合（本机 Ollama）
node test/live-guard.mjs         # 真模型下的沙箱与权限门
node cli.mjs -p "任务"            # CLI 单次
node server.mjs --port 7812      # HTTP，任意平台 POST /v1/turn
```

---

## 一、融合了什么，冲突怎么裁的

三家运行时对象模型互不兼容（WorkBuddy 事件总线 / Qoder 混淆 worker / Trae VSCode 扩展），**字节码不能拼**。能做的是**抽机理 + 统一契约 + 自研实现**。

| 能力 | 来源 | 融合裁决 |
|---|---|---|
| 事件总线（`服务.动作` 命名、143 事件模型） | WorkBuddy `host-api.json` | 全盘采用。未知事件返回 `handled:false` 降级，不崩 |
| **权限门 `tool.check` 独立于模型** | WorkBuddy | **强制**。另两家是模型说调就调，这里统一走门，安全默认 `deny` |
| `prompt.compose(facts)` 分节组装 | WorkBuddy | 统一成 7 节固定顺序 + 字符预算；人格不再是硬编码长文本 |
| `model.complete / fork / classify` | WorkBuddy + Qoder | 三函数齐全。`classify` 就是 Qoder 那套意图路由，只取语义不取字节码 |
| 子代理 `agent.register / spawn / list` | WorkBuddy | 进程内子会话（不跨进程），独立上下文、共享工具表、递归限深 2 |
| 上下文压缩 `session.compact` | WorkBuddy | 有模型走真摘要，无模型降级为折叠标注 |
| computer-use 手眼 | Trae `cua_driver_sdk.dll` | **只留接口位**，未实现。需要时按工具注册进来 |
| 技能目录（101 项） | 上一阶段抽取 | 统一 `{id,name,description,binding,vendor,source}`，`vendor-bound` 默认排除 |

三处必须说明的不适应：

1. **`classic.*` 43 个 hooks** 是 Claude Code 的命名，与 WorkBuddy 一一对齐。这套循环属业界通用结构，所以照标准自研、不抄字节码。本内核已实现 `PreToolUse` / `PostToolUse` 两个真触发点，其余按需挂 `hook.add`。
2. **Qoder 的 34 MB `obf.mjs`** 只能提字符串，无法当可运行代码复用。它的价值是证明"意图分类"是一个独立器官——已由 `model.classify` 承接。
3. **Trae 的 CUA 依赖 31 MB 原生 DLL**，离开 Trae 宿主跑不动。所以只保留 `ceiling: 'exec'` 的权限档位和工具注册位，不搬 DLL。

---

## 二、回合链（这是内核本体）

```
session.start
 └─ turn.start
     ├─ prompt.compose        7 节 + 预算，前缀稳定利于缓存
     ├─ model.complete        带 tools 定义调用
     ├─ model.classify        意图/技能路由（可选）
     ├─ tool.check  → allow / ask / deny      ← 模型之外的独立决策
     ├─ tool.call   → 权限门放行才执行
     ├─ turn.step             工具结果回灌，进入下一步
     └─ turn.complete / turn.abort
 └─ session.compact
```

实测事件序列（自测第 12 项断言）：

```
turn.start → prompt.compose → model.complete → classic.PreToolUse
→ tool.check → tool.call → classic.PostToolUse → turn.step → turn.complete
```

---

## 三、对外 21 服务（可用子集）

`kernel.services()` 返回扁平 API，命名与 WorkBuddy 契约同构，平台侧可原样映射：

| 服务 | 方法 | 状态 |
|---|---|---|
| session | `start` `end` `compact` `usage` | 已实现 |
| turn | `run` `abort` | 已实现 |
| prompt | `compose` | 已实现 |
| model | `complete` `fork` `classify` | 已实现 |
| tool | `list` `check` `call` `register` `unregister` | 已实现 |
| agent | `register` `spawn` `list` | 已实现 |
| skill | `match` `read` | 已实现 |
| state | `get` `set` | 已实现 |
| store | `get` `set` | 已实现（磁盘 KV，原子写） |
| hook | `add` | 已实现 |
| ui / audio / mcp / telemetry / env / process / http / clock | — | **未实现**，按需注册 |

没实现的不是漏了，是故意留空：这些是宿主强相关的（UI 渲染、音频、MCP 连接、进程管理），接哪个平台就由哪个平台注册实现。内核只保证契约位在。

---

## 四、三种接入方式

### 1. CLI（人用 / 脚本用）

```bash
node cli.mjs -p "把这个目录的代码审一遍" --plan --trace
node cli.mjs --interactive            # REPL：/clear /trace /usage /exit
node cli.mjs --json-lines             # 平台 sidecar：stdin 每行一个 {"message","sessionId"}
```

### 2. HTTP（任意平台）

```bash
node server.mjs --port 7812 --backend openai --base-url <endpoint> --model <name>
```

```bash
GET  /health
POST /v1/session          {"meta":{...}}              -> {sessionId}
POST /v1/turn             {"sessionId","message"}     -> {text,steps,usage,...}
POST /v1/turn/stream      同上，SSE 逐事件推送
POST /v1/tool             {"name","input"}            -> {ok,value,decision}
POST /v1/session/compact
GET  /tools /agents /trace
```

已实测：`/health` 返回 `{model:"mock", skills:101, tools:3, agents:[explorer,reviewer,writer]}`；`/v1/turn` 正常出答复；`/v1/tool` 调 `fs_list` 返回真实目录。

### 3. SDK（Node 宿主直接 import）

```js
import FusionKernel, { createModel, SkillRouter } from './agents/fusion-core/src/kernel.mjs';

const model = createModel({ backend: 'openai', baseURL: '...', apiKey: '...', model: '...' });
const skills = new SkillRouter({ indexPath: 'docs/agent-fusion/fused/skills-index.json' });
await skills.load();

const kernel = await FusionKernel.create({ model, skills, workspace: process.cwd() });
const s = await kernel.createSession({ meta: { platform: 'tauri-app' } });
const r = await kernel.runTurn(s, '用户的自然语言需求');
```

---

## 五、接模型（后端可换，契约不变）

```js
// 1) 任意 OpenAI 兼容端点（OpenAI / 豆包 Ark / 硅基流动 / DSH 8787 / 自建代理）
createModel({ backend: 'openai', baseURL: 'https://...', apiKey: '...', model: '...' })

// 2) 本地 Ollama
createModel({ backend: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'qwen3:8b' })

// 3) 离线 mock（无模型也能跑通全链路，自测用这个）
createModel({ backend: 'mock' })
```

上层只认三个函数，换模型等于换一个实现，回合链一行不动。

---

## 六、自测覆盖（17/17 通过）

| 项 | 验证内容 |
|---|---|
| 基础回合 | 无工具也能产出答复，记忆落 assistant |
| 工具调用 | `allow` 工具真实执行，结果以 `role:tool` 回灌 |
| 权限门 deny | 未注册工具被拒、写审计、回合不崩 |
| 权限门 ask | 无授权回调 → 默认拒绝；有回调 → 放行并真写盘 |
| 工具沙箱 | 跨盘符 `C:\...` / UNC / 相对越界 全部拦截 |
| 步数上限 | 无限工具调用在 `maxSteps` 处截停，`stopReason=max_steps` |
| 提示组装 | 分节 ≥4，总字符 ≤ 预算，身份节在 |
| 技能路由 | 101 项索引加载，命中 PPT 技能，`vendor-bound` 被排除 |
| 上下文压缩 | 早轮折叠成摘要，保留近 4 条 |
| 子代理 | `spawn explorer` 跑完返回结果，3 种内置类型 |
| 记忆 | `StateStore` + `DiskStore` 落盘可回读 |
| 事件轨迹 | 7 个必需事件 + `classic.PreToolUse` 全齐 |
| services() | 11 个契约方法齐全且可调用 |
| 事件总线 | 未知事件 `handled:false`，无错误 |
| 回合中止 | `abort` 后 `stopReason=aborted` |
| 并发排队 | 同会话两个回合同时发起，记忆顺序不交错 |

---

## 七、真模型联调（已跑通，2026-11-27）

接入本机 Ollama `spark-x2.6-4b:q4`（3.5 GB，4B 量化），不是 mock。

**实测结果**

| 场景 | 结果 |
|---|---|
| 工具回合（列目录） | 3 步 / 3 次真实工具调用 / 10.1s / 准确读出文件大小 |
| 递归列举 | 模型自己传 `depth:2`，1 次工具拿全 17 项，无遗漏 |
| 沙箱越界 | `live-guard` PASS：读 `C:\Windows\...\hosts` 被拒 |
| 写权限门 | `live-guard` PASS：无人授权时写文件被拒 |
| HTTP 同 session 多轮 | 第二轮基于第一轮记忆作答，数值一致 |

**联调中修掉的 4 个真 bug**（mock 测不出来，只有接真模型才暴露）

1. `OLLAMA_HOST` 不带协议（`127.0.0.1:11434`）→ `Failed to parse URL`。补端点规范化。
2. Ollama 要求 `tool_calls.function.arguments` 是**对象**，回传 JSON 字符串直接 400（`"Value looks like object, but can't find closing '}' symbol"`）。加消息适配层。
3. `--backend ollama` 未指定 base-url 时退回 OpenAI 默认端点 → `fetch failed`。改为按后端选默认端点。
4. **沙箱真实漏洞**：`path.relative('E:\\a','C:\\b')` 在 Windows 跨盘符返回**绝对路径**而非 `..`，旧的 `rel.startsWith('..')` 检查失效，模型真读到了 `C:\Windows\System32\drivers\etc\hosts`。改为判定"相对路径不以 `..` 开头 **且** 不是绝对路径"，并拒绝 UNC/设备路径。
5. **并发竞态**：同会话两条消息并发时，CLI/HTTP 各自又建了一个会话，记忆互不可见（实测答出错误数字）。会话创建加 pending 去重 + 回合加互斥队列。

---

## 八、已知边界（没验证过的，别当已完成）

1. **OpenAI 兼容端点未实测。** 只在 Ollama 上真跑过；OpenAI / 豆包 Ark / 硅基流动 / DSH 8787 那套代码写了但没联调。
2. **`model.fork` 只是"重发全量前缀"**，服务端 caching 是否真命中未验证，降本效果未知。
3. **流式输出只有 SSE 事件推送，没有 token 级增量**，长回答要等整块返回。
4. **子代理并发未测**（现在是进程内串行）。
5. **小模型会跑偏**：4B 模型容易"只列一层就下结论"，靠 prompt 里的"不要猜"压不住，最好在工具 description 里写清参数语义（已做）。
6. **`ui.* / mcp.* / audio.*` 服务是空的**，接 MCP 工具要自己注册。

---

## 九、目录

```
agents/fusion-core/
├── package.json
├── cli.mjs              CLI（单次 / REPL / json-lines）
├── server.mjs           HTTP（7 端点，含 SSE）
├── src/
│   ├── bus.mjs          事件总线（错误隔离 / 环形日志 / 未知事件降级）
│   ├── kernel.mjs       内核：会话 + 回合状态机 + services() 契约面
│   ├── prompt.mjs       7 节分节组装 + 字符预算裁剪
│   ├── tools.mjs        工具注册 + 权限门（allow/ask/deny + ceiling）+ 内置 fs 工具
│   ├── model.mjs        complete / fork / classify，mock + openai + ollama
│   ├── memory.mjs       StateStore / DiskStore / SessionMemory（压缩）
│   ├── skills.mjs       101 项技能索引路由 + 正文按需读取
│   └── agents.mjs       子代理 register / spawn / list + 3 种内置类型
└── test/smoke.mjs       16 项自测
```

上游图纸：`docs/agent-fusion/fused/brains/README.md`（三家定位）、`workbuddy-brain-map.md`（21 服务 / 143 事件 / 562 类型全图）。
