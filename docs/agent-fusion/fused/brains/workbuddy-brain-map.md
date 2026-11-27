# WorkBuddy Agent 运行时契约（大脑结构图）

> 来源：`builtin/host-api.json`（`@genie/agent-harness` 内置 mod host API）
> 规模：**21 个服务 / 143 个事件 / 562 个类型**
> 性质：这是 agent 内核的公开契约（插件/扩展可调用的宿主 API），不是提示词。

## 1. 服务列表（21）

| 服务 | 方法数 | 职责 |
|---|---|---|
| `plugin` | 2 | This plugin, as loaded: its manifest name and its directory. |
| `ui` | 15 | Display: a line under an open dialog, a redraw or a repaint, a log line, panes  |
| `model` | 3 | Completions through the session's own client and credentials. |
| `audio` | 2 | Sound: clip playback and platform speech. |
| `mcp` | 2 | The engine's MCP servers: calling a connected one's tools, and connecting one t |
| `session` | 15 | The running session, read as plain data; compacting it; and sending a message f |
| `turn` | 1 | The running model turn: ending it. |
| `prompt` | 5 | Submitting a prompt the model reads as a user turn, and the person's prompt box |
| `tool` | 5 | The tools the model has in this session, and running one. |
| `command` | 4 | The slash commands the person can run in this session, and running one. |
| `config` | 2 | Every row of the settings menu (`/config`), the panel's own and each enabled pl |
| `telemetry` | 2 | Analytics: first-party rows and feature marks for Anthropic, and records for th |
| `agent` | 3 | Subagents. |
| `fs` | 6 | The file system as the engine's own process reaches it; a relative path is unde |
| `store` | 4 | This plugin's own key-value store, kept between sessions and hot reloads; value |
| `state` | 2 | Named values held by the host for the session, each with a version: plain data  |
| `clock` | 4 | The time and timers, each an event through the host: `clock.now` reads the time |
| `http` | 2 | The network, through the host. |
| `process` | 2 | Commands on the host, run as the user the session runs as. CLI only.  Local ex |
| `settings` | 1 | What the settings files, `--settings` and managed policy hold, as the engine ru |
| `env` | 2 | The environment of this process, the one every Bash child, MCP server and `$.pr |

## 2. 核心器官：方法签名

### model — Completions through the session's own client and credentials.

- `complete` — `complete: (request: ModelCompleteRequest, options?: ModelCompleteOptions) => Promise<ModelCompleteResult>;`
  - Runs one text completion through the session's own API client and resolves a result: the reply's text and cost, or why there is no text.  No tools, no history, no system prompt beyond the CLI's identity block and `request.system`; ModelCompleteRequest says
- `fork` — `fork: (request: ModelForkRequest) => Promise<ModelForkResult>;`
  - Runs one tool-less completion over the session's OWN transcript as the main thread last sent it, so the API serves that prefix from its cache.  The main thread's last request again (its model, system prompt, tools, messages) with `prompt` after it: every t
- `classify` — `classify: (text: string, labels: readonly string[], options?: ClassifyOptions) => Promise<string | undefined>;`
  - Picks one of `labels` for `text` with one completion over `$.model.complete` and a fixed classifier prompt.  `text` is data; the model answers with a label alone. It resolves `undefined` when the answer named none of `labels`. A failed request, an abort o

### prompt — Submitting a prompt the model reads as a user turn, and the person's prompt box: read as it stands, written, or proposed into.

- `submit` — `submit: EventCalls['prompt']['submit'];`
  - Submits a prompt: the event `prompt.submit`, the same call the engine makes for a typed prompt; a turn of its own, once the session is idle.  It goes through every hook but the calling one (the plugin's others see it) with `e.origin` `{ kind: 'plugin', nam
- `read` — `read: () => Promise<PromptBox>;`
  - Returns the prompt box as it stands, the draft typed so far and the cursor's offset into it, so a `fill` can keep what the person typed.  Never rejects: `{ text: '', cursor: 0 }` where the session draws no box (a -p run, an SDK host) or none is mounted yet
- `fill` — `fill: (input: PromptFillArgs) => Promise<PromptFilled>;`
  - Puts `input.text` in the prompt box as the draft, by `mode`: `replace` (the default) over it, `append` after it, `insert` at the cursor.  The event `prompt.fill` through the other plugins' hooks; `isFilled: false` under a dialog or headless. To hand the mo
- `suggest` — `suggest: EventCalls['prompt']['suggest'];`
  - Proposes `input.text` as the prompt box's dim suggestion, Tab to take: the event `prompt.suggest`, as the engine's own guess after a turn.  It goes through every other plugin's hook with `e.origin` `{ kind: 'plugin', name }`, the engine's own suggestions o
- `compose` — `compose: EventCalls['prompt']['compose'];`
  - Returns the system prompt's sections for `facts`: the event `prompt.compose`, the call the engine makes for every prompt it sends.  A fact left out is the session's own (its model, its tools). Through every other plugin's hook, over the engine's own compos

### turn — The running model turn: ending it.

- `abort` — `abort: (input: OpEventOf['turn.abort']) => Promise<void>;`
  - Cancels the running model turn: the one whose id `turn.start` handed this plugin, its running tools stopped, no interruption marker.  The event `turn.abort`, seen by the hooks above; the prompt this plugin submits next is the context. Rejects, naming both 

### tool — The tools the model has in this session, and running one.

- `list` — `list: () => Promise<ToolInfo[]>;`
  - Returns the tools the model can call now, built-in and MCP alike, in the order the model sees them.
- `call` — `call: EventCalls['tool']['call'];`
  - Calls a tool: the event `tool.call`, the same call the engine makes for the model's tool calls, under a `tool_use_id` of its own.  It runs through every hook but the calling one (the plugin's others see it), the permission check and its dialog, then the to
- `check` — `check: EventCalls['tool']['check'];`
  - Asks the engine's permission decision for a tool call now: the event `tool.check`, resolved to `{ decision, reason?, rule?, ceiling? }`.  The hooks run (the calling hook's own frame skipped, `next.origin` this plugin, no `tool_use_id`); nothing runs, no di
- `register` — `register: (tool: ToolSpec) => Promise<OpValueOf['tool.register']>;`
  - Declares a tool the model can call from the next prompt on: the name, description and input schema of `mcp__<plugin>__<name>`.  Serve it with a `tool.call` hook on `{ tool: "mcp__<plugin>__<name>" }` that returns the result (a call no hook answers fails); 
- `unregister` — `unregister: (name: string) => Promise<void>;`

### agent — Subagents.

- `spawn` — `spawn: EventCalls['agent']['spawn'];`
  - Spawns a subagent: the event `agent.spawn`, the same call the engine makes when the Agent tool starts one; the engine fills the rest.  It runs every hook but the calling one, then the Agent tool in the background under this call's origin: `{ model, agentId
- `list` — `list: () => Promise<AgentInfo[]>;`
  - Returns the session's agents so far, subagents and teammates: the ones the model spawned and the ones plugins did alike.  One entry an agent, until the engine drops its task: as a teammate ends or seconds after, a subagent's later. Loops the engine tracks 
- `register` — `register: (spec: AgentSpec) => Promise<OpValueOf['agent.register']>;`
  - Defines an agent type the Agent tool dispatches from the next turn on, named `<plugin>:<name>`: the event `agent.register`.  Every field takes effect as in an agent file; re-registered, a name is replaced; unloaded, a plugin's types go. `agent.offer` hides

### session — The running session, read as plain data; compacting it; and sending a message from it to another agent or session.

- `messages` — `messages: SessionMessagesCall;`
  - Returns the transcript so far, one SessionMessage per user or assistant message; progress rows, `$.ui.log` lines and notices are not messages.  With `{ agentId }`, one of this session's agents' instead (a subagent, a fork, a teammate in this process): what
- `cwd` — `cwd: () => Promise<string>;`
  - Returns the directory the session runs in, absolute.
- `root` — `root: () => Promise<string>;`
  - Returns the session's project root, absolute: where it started, or where `/cd`, a host's directory change or a worktree move took it.  A shell `cd` during the session does not move it; nested instruction files are read only beneath it.
- `model` — `model: () => Promise<string>;`
  - Returns the main loop's model, as `/model` shows it.
- `turns` — `turns: () => Promise<number>;`
  - Returns how many prompts the user has sent this session (user turns in the transcript).
- `id` — `id: () => Promise<string>;`
  - Returns the session's id (the transcript file's name).
- `repo` — `repo: () => Promise<SessionRepo | null>;`
  - Returns the git repository the session runs in, read from the working copy on each call; null when the directory is not inside one.
- `surfaces` — `surfaces: () => Promise<readonly RenderSurface[]>;`
  - Returns every surface the session draws on, each once: `terminal` under the REPL first, then the remote ones in the order they attached.  A session may draw on several at once (a terminal and two phones): clients attach (`session.attach`) and detach, and a
- `surface` — `surface: () => Promise<RenderSurface | null>;`
  - Returns the first of `$.session.surfaces()`, or null where nothing draws.
- `usage` — `usage: (args?: SessionUsageArgs) => Promise<SessionUsage>;`
  - Returns when the session began, and the context window's fill, the rate-limit windows and the cost as the status line has them, itemized.  The plain call costs nothing; `"full"` counts each category with the token-count API as /context does, `"summary"` es
- `version` — `version: () => Promise<SessionVersion>;`
  - Returns the version of the engine the session runs on, the release it is built from, and when it was built.  The same three values the engine's own analytics rows carry, answered in every mode and build; `base` is absent when the version is not spelled as
- `compact` — `compact: EventCalls['session']['compact'];`
  - Compacts the conversation: the event `session.compact` with `trigger` `plugin`, the same call `/compact` makes, between turns.  It runs through every hook but the calling one, then core: a summary and the kept messages in the transcript's place. Resolves `
- `send` — `send: EventCalls['session']['send'];`
  - Sends a plain-text message to another agent or session: the event `session.send`, the model's SendMessage tool's own call and delivery.  `to` is the tool's spelling (a name, an agent id, a received `from` address) or `{ sessionId }` / `{ agentId }`; framed
- `append` — `append: (args: SessionAppendArgs) => Promise<SessionAppendResult>;`
  - Appends a row to a conversation of the session: the event `session.append`, the engine's own call for every row it keeps.  A user-role row the person does not see as typed or a notice, of text blocks alone in this release (else refused with the reason): li
- `authorize` — `authorize: () => Promise<SessionAuthorization>;`
  - Holds the session's Anthropic credential on the host and answers an opaque handle and its kind; the secret never reaches the plugin.  The handle is spent through `$.http.fetch(url, { auth: handle })`, which sets the credential header, only for a first-part

## 3. 事件总线（143）

### 回合循环（4）

`turn.abort` · `turn.complete` · `turn.start` · `turn.step`

### 提示组装（11）

`prompt.attachment` · `prompt.autocomplete` · `prompt.compose` · `prompt.context` · `prompt.edit` · `prompt.fill` · `prompt.mention` · `prompt.read` · `prompt.section` · `prompt.submit` · `prompt.suggest`

### 工具与权限（8）

`mcp.call` · `mcp.connect` · `tool.call` · `tool.check` · `tool.describe` · `tool.list` · `tool.register` · `tool.unregister`

### 模型调用（3）

`model.classify` · `model.complete` · `model.fork`

### 会话与上下文（21）

`session.append` · `session.attach` · `session.authorize` · `session.compact` · `session.cwd` · `session.detach` · `session.end` · `session.id` · `session.measure` · `session.messages` · `session.model` · `session.receive` · `session.repo` · `session.root` · `session.send` · `session.start` · `session.surface` · `session.surfaces` · `session.turns` · `session.usage` · `session.version`

### 子代理（4）

`agent.list` · `agent.offer` · `agent.register` · `agent.spawn`

### 技能与命令（6）

`command.describe` · `command.list` · `command.register` · `command.run` · `command.unregister` · `skill.prompt`

### 记忆与状态（10）

`config.describe` · `config.list` · `config.set` · `settings.read` · `state.get` · `state.set` · `store.delete` · `store.get` · `store.keys` · `store.set`

### 环境手脚（16）

`clock.after` · `clock.every` · `clock.now` · `clock.sleep` · `env.get` · `env.set` · `fs.ancestors` · `fs.exists` · `fs.list` · `fs.read` · `fs.stat` · `fs.write` · `http.fetch` · `http.route.register` · `process.run` · `process.spawn`

### 人机界面（20）

`ui.blit` · `ui.close` · `ui.copy` · `ui.fault` · `ui.focus` · `ui.input` · `ui.invalidate` · `ui.log` · `ui.message` · `ui.notice` · `ui.open` · `ui.panes` · `ui.press` · `ui.render` · `ui.resolve` · `ui.scroll` · `ui.select` · `ui.selection` · `ui.status` · `ui.toast`

### 遥测（2）

`telemetry.log` · `telemetry.mark`

### 插件（1）

`plugin.register`

### 引擎（1）

`engine.create`

### Claude Code 兼容 hook（33）

`classic.ConfigChange` · `classic.CwdChanged` · `classic.DirectoryAdded` · `classic.Elicitation` · `classic.ElicitationResult` · `classic.FileChanged` · `classic.InstructionsLoaded` · `classic.MessageDisplay` · `classic.Notification` · `classic.PermissionDenied` · `classic.PermissionRequest` · `classic.PostCompact` · `classic.PostModelSwitch` · `classic.PostToolBatch` · `classic.PostToolUse` · `classic.PostToolUseFailure` · `classic.PreCompact` · `classic.PreModelSwitch` · `classic.PreToolUse` · `classic.SessionEnd` · `classic.SessionStart` · `classic.Setup` · `classic.Stop` · `classic.StopFailure` · `classic.SubagentStart` · `classic.SubagentStop` · `classic.TaskCompleted` · `classic.TaskCreated` · `classic.TeammateIdle` · `classic.UserPromptExpansion` · `classic.UserPromptSubmit` · `classic.WorktreeCreate` · `classic.WorktreeRemove`

## 4. 循环骨架（由事件推导）

```
session.start
  └─ turn.start            ← 一个回合开始，分配 turn id
       ├─ prompt.compose    ← 按 facts 分节组装系统提示（人格/规则/技能/上下文）
       ├─ model.complete    ← 调模型；model.fork 分流，model.classify 意图/标签分类
       ├─ tool.check        ← 工具权限门：decision / reason / rule / ceiling
       ├─ tool.call         ← 执行工具（内置 + MCP）
       ├─ turn.step         ← 回合内推进（工具结果回灌）
       └─ turn.complete     ← 回合结束；turn.abort 可中止
  └─ session.compact       ← 上下文压缩；session.usage 计费度量
```

## 5. 与"提示词"的区别

- 提示词是 `prompt.compose` 的**输入参数**（facts/sections），不是大脑本体。
- 大脑本体 = 事件总线 + 服务契约 + 回合状态机 + 工具权限门 + 上下文压缩策略 + 子代理编排。
- `classic.*` 43 个 hook 与 Claude Code 的 hook 命名对齐（PreToolUse/PostToolUse/PreCompact/SubagentStart 等），说明这套循环是业界通用结构，可自研复刻。