# fusion-core — 总控 Agent 内核

一套可独立运行的 Agent 运行时：自带回合循环、工具权限门、记忆、技能库、子代理。
零依赖（只用 Node 内置模块），模型后端可换，可给任意平台当总控层。

```
node test/smoke.mjs              # 27 项自测，全绿（mock，不需要模型）
node test/live-ollama.mjs        # 真模型工具回合（本机 Ollama）
node test/live-guard.mjs         # 真模型下的沙箱与权限门
node cli.mjs -p "任务"            # CLI 单次
node server.mjs --port 7812      # HTTP，任意平台 POST /v1/turn
```

一份代码 / 一个进程 / 一条状态机。外部依赖：0。

---

## 一、设计取舍

Agent 运行时这个东西，各家实现差异主要在八处。这里每一处的选择与理由：

| 设计点 | 这里怎么做 | 为什么 |
|---|---|---|
| 通信骨架 | 事件总线，`服务.动作` 点分命名 | 解耦：宿主、UI、日志、测试都能挂监听，不改主流程 |
| 系统提示 | 按 fact 分 7 节组装，带字符预算 | 人格不是硬编码长文；节可单独替换、可裁、前缀稳定利于缓存 |
| 工具权限 | `tool.check` 独立于模型，三级判定 allow/ask/deny | 换谁当脑，机器都不会被一句话交代出去。未授权默认拒 |
| 权限档位 | `strict` / `auto` / `loose` 三档（见第四节第 4 小节） | 同一个内核既能当严格的生产总控，也能当无人值守批处理，换档不改代码 |
| 工具沙箱 | 路径必须落在工作区内，跨盘符/UNC/设备路径一律拒 | 模型幻觉出绝对路径时不能真去读 |
| 人机交互 | 四个原语分开建模（ask / confirm / authorize / takeover），结果六态 | 压成一个布尔之后，"用户拒绝"和"用户没回"就分不开，模型只能瞎猜 |
| 消息游标 | 序号单调去重，洞不许跳，补页必须真前进 | 多端同看一场对话，丢一个包就会出现"它答了一半" |
| 上下文 | 早轮折叠成摘要 + 保留近轮 | 长任务不炸上下文；无模型时降级为标注折叠 |
| 子代理 | 进程内子会话，独立上下文、共享工具表、递归护栏在 `spawn` 唯一入口 | 分兵不串味；护栏挂在 spawner 实现里会被换 spawner 绕掉 |
| 并发 | 同会话回合加互斥队列，会话创建去重 | 两条消息并发会把记忆写成交错的糊 |
| 模型 | 只认 `complete / fork / classify` 三函数 | 换模型等于换一个实现，回合链一行不动 |
| 行为规则 | `rules/` 8 份内联纪律，按重要性整份装载，默认预算 2400 字符 | 全量 15 KB 会把 4B 小模型的上下文直接撑爆（实测 4348 tokens > 4096） |
| 鉴权与跨域 | HTTP 默认不开 CORS；给了 `--token` 强制校验 | 浏览器 JSON 请求要先过预检，关掉 CORS 才挡得住"任意网页打本地内核" |

---

## 二、回合链

```
session.start
 └─ turn.start
     ├─ prompt.compose        7 节 + 预算
     ├─ model.complete        带 tools 定义调用
     ├─ model.classify        意图 / 技能路由（可选）
     ├─ tool.check  → allow / ask / deny      ← 模型之外的独立决策
     ├─ tool.call   → 权限门放行才执行
     ├─ turn.step             工具结果回灌，进入下一步
     └─ turn.complete / turn.abort
 └─ session.compact
```

实测事件序列（自测第 12 项断言）：

```
turn.start → prompt.compose → model.complete → hook.tool.pre
→ tool.check → tool.call → hook.tool.post → turn.step → turn.complete
```

---

## 三、对外服务面

`kernel.services()` 返回扁平 API，平台侧可原样映射：

| 服务 | 方法 | 状态 |
|---|---|---|
| session | `start` `end` `compact` `usage` | 已实现 |
| turn | `run` `abort` | 已实现 |
| prompt | `compose` | 已实现 |
| model | `complete` `fork` `classify` | 已实现 |
| tool | `list` `check` `call` `register` `unregister` | 已实现 |
| user | `ask` `confirm` `authorize` `takeover` `granted` `revoke` `audit` | 已实现 |
| agent | `register` `spawn` `list` | 已实现 |
| skill | `match` `read` | 已实现 |
| state | `get` `set` | 已实现 |
| store | `get` `set` | 已实现（磁盘 KV，原子写） |
| hook | `add` | 已实现 |
| ui / audio / mcp / telemetry / env / process / http / clock | — | **未实现**，接哪个平台由哪个平台注册 |

未实现的不是漏了，是宿主强相关：UI 渲染、音频、MCP 连接、进程管理。内核只保证契约位在。

---

## 四、接入方式与交互层

### 1. CLI

```bash
node cli.mjs -p "把这个目录的代码审一遍" --plan --trace
node cli.mjs --interactive            # REPL：/clear /trace /usage /exit
node cli.mjs --json-lines             # 平台 sidecar：stdin 每行一个 {"message","sessionId"}
```

### 2. HTTP

```bash
node server.mjs --port 7812 --backend openai --base-url <endpoint> --model <name>
```

```bash
GET  /health
POST /v1/session          {"meta":{...},"facts":{...}} -> {sessionId}
POST /v1/turn             {"sessionId","message"}     -> {text,steps,usage,...}
POST /v1/turn/stream      同上，SSE 逐事件推送
POST /v1/tool             {"name","input"}            -> {ok,value,decision}
POST /v1/session/compact
POST /v1/facts            {"sessionId","facts":{...}} 写入长期事实
GET  /tools /agents /trace
```

鉴权与跨域：默认只监听 `127.0.0.1` 且不返回 CORS 头。要给浏览器直连，显式给
`--allow-origin <origin>`；要开鉴权，给 `--token <值>`（请求带 `x-fusion-token` 或 `Authorization: Bearer`）。

### 3. SDK

```js
import FusionKernel, { createModel, SkillRouter } from './agents/fusion-core/src/kernel.mjs';

const model = createModel({ backend: 'openai', baseURL: '...', apiKey: '...', model: '...' });
const skills = new SkillRouter({ indexPath: 'agents/fusion-core/skills/index.json' });
await skills.load();

const kernel = await FusionKernel.create({ model, skills, workspace: process.cwd() });
const s = await kernel.createSession({ meta: { platform: 'your-platform' } });
const r = await kernel.runTurn(s, '用户的自然语言需求');
```

### 4. 权限档位（三档）

`permissionMode` 一个参数控制整条权限链，CLI 用 `--permission`，HTTP 同参，SDK 传 `permissionMode`。默认 `auto`。

| 档位 | 语义 | 读工具 | 写工具 | 链接指向工作区外 |
|---|---|---|---|---|
| `strict` 严 | 必须用户允许 | 问 | 问 | 问（批准才放行） |
| `auto` 中 | 自动按风险判定（默认） | 自动放行 | 问 | 自动拒绝 |
| `loose` 宽 | 完全允许 | 自动 | 自动 | 跳过真实落点判定，直接放 |

```bash
node cli.mjs --interactive --permission strict     # 每步都问人
node cli.mjs -p "整理这批文件" --permission loose  # 无人值守，全自动
```

```js
const kernel = await FusionKernel.create({
  model, skills, workspace,
  permissionMode: 'strict',
  onAsk: async ({ name, escalation, reason }) => {
    // 返回 true = 本次允许；返回 false/抛错 = 拒绝
    // escalation === 'link-outside' 表示这是"要走链接去区外"的升级申请
    return await askTheHuman(name, reason);
  },
});
```

两条铁律不受档位影响：**未注册的工具永远 deny**；**工作区字符串越界（`..` / UNC / 设备路径 / 跨盘符）永远 deny**。档位只调"要不要问人"和"要不要跟随链接"，不调这两条。

严档下的链接越界走"执行中申请升级"：handler 抛 `code=NEED_APPROVAL`，权限门停下来问一次，批准后带 `allowLinkOutside` 重跑一次，只准升级一次，防死循环。没有配 `onAsk` 就直接拒，不会崩。

### 5. 人机交互（四种原语）

权限门只会回答"能不能执行"。真到要跟人说话，是四件完全不同的事：

| 原语 | 什么时候用 | 用户的答复是什么 |
|---|---|---|
| `ask` | 缺必要信息，干不下去 | 一段话，或从选项里选（可多选） |
| `confirm` | 要做高危/不可逆动作 | 准 / 不准 |
| `authorize` | 要碰工作区外的目录 | 一组路径，**可能只批一部分** |
| `takeover` | 登录、验证码、扫码只能人来 | 做完了 / 跳过 |

六种结果，别混：

| 结果 | 含义 | 模型该怎么做 |
|---|---|---|
| `answered` | 用户给了内容 | 接着干 |
| `approved` | 准了 | 接着干 |
| `rejected` | 明确说不 | 换路，**不要重试** |
| `skipped` | 没答（超时/主动跳过/空答复） | 按缺省收尾，**不能当同意** |
| `dropped` | 桥上回来的东西不合法 | 按失败处理 |
| `unavailable` | 根本没有桥，或没有可接管的现场 | 说明限制，别假装做到了 |

三条硬规则：

1. **没桥不能假装批。** `unavailable` 是合法结果，默认放行不是。
2. **超时按跳过。** 不让回合无限挂住。
3. **授权要下沉校验。** 用户只批了 `E:\work\a`，模型要 `E:\work\b` 就必须拒，并把没覆盖的路径回给它。同 scope 已授权的目录会复用，不反复打扰。

宿主只需实现一个桥：

```js
const kernel = await FusionKernel.create({
  model, skills, workspace,
  onInteract: async ({ kind, id, deadline, payload }) => {
    // kind = ask | confirm | authorize | takeover
    // 返回：ask -> {reply} / {selected} / {skipped}
    //       confirm -> {allowed}
    //       authorize -> {allowed, paths}
    //       takeover -> {completed} / {skipped}
    return await myUI.show(payload);
  },
});
```

CLI 的 `--interactive` 已经自带终端桥（就地在同一行回答）。HTTP 则是"挂起 + 平台来取"：

```bash
GET  /v1/interaction/pending       # 取走待答请求
POST /v1/interaction/answer        # {"id","reply"|"allowed"|"paths"|"skipped"}
```

HTTP 侧超时取"内核与 `--interact-timeout` 中更短的那个"——否则服务端配了 2 秒也会被内核的 10 分钟盖掉（这个坑实测踩过）。

### 6. 消息游标（多端不断线）

同一场对话可能被手机、桌面、网页同时看着，推送会丢会重会乱序。规则只有一条：**每条消息带单调序号，客户端只认序号。**

- 序号 ≤ 已消费 → 重复，丢
- 序号 = 已消费+1 → 收，并连带吐出暂存的连续段
- 序号 > 已消费+1 → 有洞，先存着，**不许跳过去**
- 有洞就补：按 `beginSeq` 翻页拉，`hasMore` 为真但 `nextSeq` 不前进 → 直接报错，不空转

```js
const cursor = new MessageCursor({ persist: { load, save } });
cursor.ingest({ agentId, seq, payload });
cursor.backfill({ fetchPage, agentId, limit: 100, maxRetry: 3 });
cursor.snapshot();      // 换设备接着来
```

---

## 五、接模型

```js
// 1) 任意 OpenAI 兼容端点（含云端与本地网关）
createModel({ backend: 'openai', baseURL: 'https://...', apiKey: '...', model: '...' })

// 2) 本地 Ollama
createModel({ backend: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'qwen3:8b' })

// 3) 离线 mock（无模型也能跑通全链路，自测用这个）
createModel({ backend: 'mock' })
```

后端差异已内置处理：
- 端点可只写 `host:port`（自动补协议）
- 各后端有自己的默认端点，不会把本地模型的请求打到云端去
- Ollama 要求工具参数是对象，内部自动做 `arguments` 字符串↔对象适配
- Ollama 显式设 `num_ctx=8192`（默认 4096 装不下"系统提示 + 工具定义 + 历史"）
- Ollama 没给模型名时直接报错，不再拿云端模型名去打本地拿到 404

---

## 六、内置规则库（8 份 + 1 个角色）

`rules/` 是纯行为纪律文本，启动时装载进系统提示的「行为规则」节：

```
rules/
├── agent-loop.md              主循环纪律（探索→行动→验收）
├── tool-use.md                工具使用纪律
├── result-presentation.md     结果呈现与最终答复
├── task-management.md         任务管理与进度
├── interaction-modes.md       五种交互模式
├── memory-system.md           记忆分层
├── a2a-delegation.md          多智能体委派
└── engineering-feedback.md    工程协作铁律
personas/
└── code-reviewer.md           代码审查员角色定义
```

装载是按上面顺序**整份**累加，超出 `maxRulesChars`（默认 2400）就停，不切半条规则。
大模型或需要全量纪律时把它调大：`FusionKernel.create({ maxRulesChars: 8000 })`。

## 七、自带技能库（57 项）

`skills/` 是内核自己的资产，不依赖任何外部目录：

```
skills/
├── index.json              索引：{ id, slug, name, description, level, file }
├── pdf/SKILL.md
├── docx/SKILL.md
├── pptx/SKILL.md
├── code-review/SKILL.md
└── ...  共 57 项
```

- `level`：`pure-method`（纯方法论，26 项）/ `local-tool`（需本地工具能力，31 项）
- 路由：关键词打分（名称 3 分、描述 1 分、分类 2 分），无需模型也能命中；有模型时可用 `model.classify` 精排
- 正文按需读，读不到就只给描述（降级不报错）
- 索引带 UTF-8 BOM 也能读（Windows 常见坑）

加技能：在 `skills/` 下建 `<slug>/SKILL.md`，再往 `index.json` 里加一条。

---

## 八、自测覆盖（36 + 3 全绿）

| 项 | 验证内容 |
|---|---|
| 基础回合 | 无工具也能产出答复，记忆落 assistant |
| 工具调用 | `allow` 工具真实执行，结果以 `role:tool` 回灌 |
| 权限门 deny | 未注册工具被拒、写审计、回合不崩 |
| 权限门 ask | 无授权回调 → 默认拒绝；有回调 → 放行并真写盘 |
| 工具沙箱 | 跨盘符 `C:\...` / UNC / 相对越界 全部拦截 |
| 步数上限 | 无限工具调用在 `maxSteps` 处截停 |
| 提示组装 | 分节 ≥4，总字符 ≤ 预算，身份节在 |
| 技能路由（自带库） | 57 项加载，命中 PPT，正文可读 |
| 技能路由（外部索引） | 外部字段格式可加载、可路由、不泄漏内部路径 |
| 上下文压缩 | 早轮折叠成摘要，保留近 4 条 |
| 上下文清空 | `keepRecent=0` 真的清空，只留 1 条摘要 |
| 摘要器接线 | 注入的摘要器真被调用（不是躺在属性上） |
| 子代理 | `spawn explorer` 跑完返回结果，3 种内置类型 |
| 子代理递归 | 嵌套 spawn 被深度上限拦住（换 spawner 也拦得住） |
| 记忆 | `StateStore` + `DiskStore` 落盘可回读 |
| 持久 KV 并发 | 两个并发 `load` 拿到同一份数据 |
| 事件轨迹 | 7 个必需事件 + `hook.tool.pre` 全齐 |
| services() | 11 个契约方法齐全且可调用 |
| 事件总线 | 未知事件 `handled:false`，无错误 |
| 并发排队 | 同会话两个回合同时发起，记忆顺序不交错 |
| 回合中止 | `abort` 后 `stopReason=aborted` |
| 中止协议完整 | 中止后未执行的 `tool_calls` 全部补位，不留协议破口 |
| fs_list 上限 | 条目超上限被截断并标记 `truncated` |
| fs_read 二进制 | 二进制文件不当文本吐出来 |
| 内置规则 | 规则装载且真进「行为规则」节 |
| 长期事实 | `setFacts` 后进「长期记忆」节 |
| 软链逃逸（三档） | 建真 junction 指向区外：中档自动拒、宽档放行、严档两次询问且批准才放行、不批则拒、无回调不崩 |
| 工作区不存在 | 工作区目录还没建时首次写入不被误杀，同时越界仍拒 |
| 交互 ask | 回答 / 多选 / 主动跳过 / 空答复算跳过 / 超时算跳过 |
| 交互 confirm | 只有准与不准；宽档自动放行且不再打扰用户 |
| 交互 authorize | 只批一部分 → 判拒绝并回未覆盖路径；已授权复用；换 scope 重新问 |
| 交互无桥 | 没桥一律不可用（不默认放行）；无页面不能请求接管；桥抛异常归为不可用 |
| 交互回灌 | 模型调 `user_ask`，答复以人话进 tool 消息（"用户选择：A"） |
| 消息游标 | 重复丢弃、有洞不跳、接上后连带吐出、快照换端接着来 |
| 游标补页 | 断线补页补齐；`nextSeq` 不前进报错；上游异常重试后仍失败也报错 |

端到端（`test/http-interact.mjs`，起真进程走真 HTTP）：

| 项 | 验证内容 |
|---|---|
| 交互链路 | 请求挂起 → 平台取走 → 平台回答 → 原请求带着答复返回，队列清空 |
| 超时链路 | 没人答则按跳过返回，不把回合挂死 |
| 错误路径 | 回答不存在的 id 返回 404，不静默成功 |

---

## 九、真模型实测（2026-11-27）

接入本机 Ollama `spark-x2.6-4b:q4`（3.5 GB，4B 量化），不是 mock。

| 场景 | 结果 |
|---|---|
| 工具回合（列目录） | 3 步 / 3 次真实工具调用 / 10.1s / 准确读出文件大小 |
| 递归列举 | 模型自己传 `depth:2`，1 次工具拿全 17 项，无遗漏 |
| 沙箱越界 | PASS：读 `C:\Windows\...\hosts` 被拒 |
| 写权限门 | PASS：无人授权时写文件被拒 |
| HTTP 同 session 多轮 | 第二轮基于第一轮记忆作答，数值一致 |

联调中修掉的 5 个真 bug（mock 测不出来）：

1. 环境变量端点不带协议 → `Failed to parse URL`。补端点规范化。
2. Ollama 要求 `arguments` 是**对象**，回传 JSON 字符串直接 400。加消息适配层。
3. 指定 ollama 后端但没给 base-url → 退回云端默认端点，`fetch failed`。改为按后端选默认端点。
4. **沙箱真实漏洞**：Windows 跨盘符时 `path.relative('E:\\a','C:\\b')` 返回**绝对路径**而非 `..`，旧检查直接放行，模型真读到了 `C:\Windows\System32\drivers\etc\hosts`。改为判定"不以 `..` 开头 **且** 不是绝对路径"，并拒绝 UNC/设备路径。
5. **并发竞态**：同会话两条消息并发时，CLI/HTTP 各自又建了一个会话，记忆互不可见（实测答出错误数字）。加会话创建去重 + 回合互斥队列。

---

## 十、已知边界（没验证过的，别当已完成）

1. **OpenAI 兼容端点未实测。** 只在 Ollama 上真跑过；云端与网关那套代码写了但没联调。
2. **`model.fork` 只是"重发全量前缀"**，服务端 caching 是否真命中未验证，降本效果未知。
3. **流式只有 SSE 事件推送，没有 token 级增量**，长回答要等整块返回。
4. **子代理并发未测**（现在是进程内串行）。
5. **小模型会跑偏**：4B 模型容易"只列一层就下结论"，靠 prompt 压不住，得在工具 description 里写清参数语义（已做）。
6. **`ui.* / mcp.* / audio.*` 是空的**，接 MCP 工具要自己注册。
7. **没有 UI。** 纯内核 + CLI + HTTP。
8. **符号链接已按真实落点判定（三档控制）**：`strict` 申请用户授权、`auto` 自动拒、`loose` 直接放行。`loose` 档等于主动放弃这层防护，只该用在完全可信的工作区。
9. **持久 KV 无跨进程锁**：两个进程共用同一 `dataDir` 会互相覆盖最后一次写入。
10. **无重试、无工具并行、无速率限制**。完整清单见 `AUDIT.md` 的「已知残留风险」。
11. **交互没有并发上限**：多个会话同时发问会一起挂起等答，平台侧要自己排队（HTTP 侧有 `pending` 列表可取，但不会主动限流）。
12. **游标是单进程内存 + 可选快照**：要多端真共享，得把 `snapshot()` 写进共享存储并加锁，现在只做到"能换端接着来"。

---

## 十一、目录

```
agents/fusion-core/
├── package.json
├── cli.mjs              CLI（单次 / REPL / json-lines）
├── server.mjs           HTTP（10 端点，含 SSE、交互挂起/回答、可选 token 与 CORS）
├── AUDIT.md             代码审计报告（22 处缺陷的根因与修法）
├── src/
│   ├── bus.mjs          事件总线（错误隔离 / 环形日志 / 未知事件降级）
│   ├── kernel.mjs       内核：会话 + 回合状态机 + services() 契约面
│   ├── prompt.mjs       7 节分节组装 + 字符预算裁剪
│   ├── tools.mjs        工具注册 + 权限门 + 内置 fs 工具 + 路径沙箱
│   ├── model.mjs        complete / fork / classify，mock + openai + ollama
│   ├── memory.mjs       StateStore / DiskStore / SessionMemory（压缩）
│   ├── skills.mjs       技能索引路由 + 正文按需读取
│   ├── agents.mjs       子代理 register / spawn / list + 递归护栏 + 3 种内置类型
│   ├── interaction.mjs  人机交互四原语 + 六态结果 + 授权下沉校验
│   └── stream.mjs       消息游标：序号去重 / 洞不跳 / 断线补页
├── rules/               行为纪律 8 份（启动时装进系统提示）
├── personas/            角色定义 1 份
├── skills/              自带技能库（57 项 + index.json）
└── test/
    ├── smoke.mjs        36 项自测
    ├── http-interact.mjs 3 项 HTTP 交互链路（真进程）
    ├── live-ollama.mjs  真模型工具回合
    └── live-guard.mjs   真模型安全边界
```
