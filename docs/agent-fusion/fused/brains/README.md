# 三家 Agent 大脑：位置、形态、可融合性

> 本文件回答一个此前搞错的问题：**"大脑"不是提示词，提示词只是 `prompt.compose` 的输入参数。**
> 大脑 = 事件总线 + 服务契约 + 回合状态机 + 工具权限门 + 上下文压缩 + 子代理编排 + 模型三函数。
> 这些都在本机安装包里，形态是 JS 运行时（非加密、非 DRM）。

## 1. 实锤位置（本机）

| 产品 | 大脑内核 | 路径 | 规模 | 形态 | 可读性 |
|---|---|---|---|---|---|
| WorkBuddy | `@genie/agent-harness` | `%LOCALAPPDATA%\Programs\WorkBuddy\resources\app.asar.unpacked\node_modules\@genie\agent-harness` | 838 文件 / 47 MB / 29 模块 | 模块化 JS（未混淆） | **高：契约与模块结构完整可读** |
| Qoder CN | `@qoder-ai/qoder-cn-agent-sdk` | `%LOCALAPPDATA%\Programs\Qoder CN\resources\app.asar.unpacked\node_modules\@qoder-ai\qoder-cn-agent-sdk\dist\_worker` | 213 文件 / 41 MB，核心 `qoder-worker-runtime.obf.mjs` 34 MB | **混淆 mjs** | 低：仅能提字符串/接口痕迹 |
| Trae CN | `ai-completion` 扩展 + `byted-solo.builtin-mcp` | `%LOCALAPPDATA%\Programs\Trae CN\resources\app\extensions\{ai-completion, byted-solo.builtin-mcp}` | extension.js 3.8 MB + computer-use-mcp 2.4 MB | VSCode 扩展（压缩 JS） | 中：可提工具定义与协议字符串 |

补充：Trae 的 `byted-solo.builtin-mcp` 含 `computer-use-mcp`（含 `cua_driver_sdk.dll` 31 MB、`TraeRecordReplayRuntime.exe`），这是它的"手眼"——屏幕操作与录制回放能力。

## 2. WorkBuddy 大脑解剖（唯一完整可读的一套）

29 个脑区模块（`lib/`）：

```
agent          (v2.js 172KB 核心)      protocol   (ACP v2，824KB，21 文件)
runtime        (181KB, 28 文件)        session    (75KB, 22 文件)
integration    (117KB, 21 文件)        transport  (62KB)
server         (48KB)                  product    (42KB)
subagent       (39KB, 6 文件)          effect-runtime (60KB)
telemetry      (31KB)                  cli        (22KB)
plugin         (20KB)                  client     (19KB)
components     (17KB, 34 文件)         mcp-server (14KB)
config/settings/checkpoint/skills/tasks/agent-registry/harness/module/internal/binary/auth
```

**公开契约（`cli/builtin/mods/host-api.json`，216 KB）：**
- 21 个服务、143 个事件、562 个类型
- 服务：`plugin ui model audio mcp session turn prompt tool command config telemetry agent fs store state clock http process settings env`
- 完整结构图见 [`workbuddy-brain-map.md`](workbuddy-brain-map.md)

**循环骨架（由事件推导）：**

```
session.start
 └─ turn.start                     回合开始，发 turn id
     ├─ prompt.compose             按 facts 分节组装系统提示（人格/规则/技能/上下文）
     ├─ model.complete             模型调用；model.fork 走缓存前缀；model.classify 意图分类
     ├─ tool.check                 工具权限门 → { decision, reason, rule, ceiling }
     ├─ tool.call                  执行工具（内置 + MCP）
     ├─ turn.step                  工具结果回灌、回合内推进
     └─ turn.complete              回合结束（turn.abort 可中止）
 └─ session.compact                上下文压缩；session.usage 计费度量
```

**三个关键认知（这三点就是"大脑"区别于提示词的地方）：**

1. **人格是组装出来的，不是一整块文本**。`prompt.compose(facts)` 按 fact 分节返回，缺哪个 fact 该节就是会话自身的默认（模型、工具）。所以"融合人格"= 合并 facts 生成规则，不是拼字符串。
2. **工具调用有权限门**。`tool.check` 是独立决策点（decision / reason / rule / ceiling），不是模型说调就调。这是"可管控"的根。
3. **子代理是运行时对象**。`agent.register` 定义类型，`agent.spawn` 生成实例，`agent.list` 查存活。不是写死的多角色 prompt。

**还有一个硬证据**：143 个事件里 43 个叫 `classic.*`（`PreToolUse`/`PostToolUse`/`PreCompact`/`SubagentStart`/`SubagentStop`/`SessionStart`/`SessionEnd`…），与 Claude Code 的 hook 命名对齐。说明这套回合循环是业界通用结构，**可以按公开标准自研复刻，不必抄代码**。

## 3. 融合结论（诚实版）

- **不能"三个大脑拼一个"**：三者运行时对象模型不同（WorkBuddy 事件总线 / Qoder 混淆 worker / Trae VSCode 扩展），对象互不兼容，直接拼装必然死锁。
- **能"一套规格 + 自研内核"**：以 WorkBuddy 的契约（唯一完整可读）做**规格蓝本**，Qoder/Trae 只取其中有差异的能力（Trae 的 computer-use 手眼、Qoder 的 classify 用法），在自研内核里实现同一套 21 服务 / 143 事件的子集。
- **这才是"拷大脑"的可行解**：拷的是**结构规格**（可读契约），不是字节码。字节码既不能跨栈运行、也受许可约束。

## 4. 自研内核最小闭环（下一步要写的）

按 WorkBuddy 契约裁剪到可运行的最小集：

| 优先级 | 服务/事件 | 作用 |
|---|---|---|
| P0 | `session.start` → `turn.start` → `prompt.compose` → `model.complete` → `turn.complete` | 一条能跑通的话 |
| P0 | `model.classify` | 意图分类（接意图路由） |
| P1 | `tool.list / tool.check / tool.call` | 工具调用 + 权限门 |
| P1 | `session.compact / session.usage` | 长会话不炸 / 计费 |
| P2 | `agent.register / agent.spawn / agent.list` | 子代理编排 |
| P2 | `prompt.fork`（`model.fork`） | 缓存前缀降本 |
| P2 | `state/store` | 记忆读写 |
| P3 | `ui.*`、`classic.*` hooks | 人机交互与第三方 hook 兼容 |

模型槽位仍为空——用户明确"模型后面接"。契约定好，接哪家模型都只是换 `model.complete` 的实现。
