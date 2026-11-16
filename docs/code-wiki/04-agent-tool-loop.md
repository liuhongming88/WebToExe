# 04 · 多智能体与工具循环

> 本文覆盖「需求进来之后到底发生了什么」：总控编排、意图判定、工具注册表、模型工具循环、编译门禁、自愈与收尾。

## 1. 总控（Orchestrator）

入口：`app/src/stores/orchestrator.ts` → `dispatch(prompt)`。

```
dispatch(text)
 ├─ log「总控接管」
 ├─ classifyTask(text) → code | ui | heavy
 ├─ 开发者模式？
 │    ├─ 是 → devmode.generateWithTools(text)
 │    └─ 否 → requirement.analyze(text)
 │             → 播种 Plan v1
 │             → 环境阻塞提示
 │             → agent.routeAndSend(text)（专业模式）
 └─ 根据结果更新 phase：analyzing / deploying / generating / repairing / done / aborted
```

职责边界：总控只做「分类 + 派发 + 仲裁 + 状态广播」，不复制具体执行逻辑。

`classifyTask()` 优先级：`heavy`（音频 / 模型 / OpenCV / FFmpeg 等）→ `ui`（界面 / 游戏 / H5）→ `code`。

## 2. 意图判定

`app/src/stores/requirement.ts` 提供三层判定：

| 函数 | 作用 | 结果 |
|---|---|---|
| `isChatOnlyIntent(text)` | 大段纯文本且无执行词 | `CHAT_ONLY`：只对话，不碰工具链 |
| `isAnalyzeIntent(text)` | 分析 / 检查现有代码 | 注入本地源码上下文，纯文本回复，不编译 |
| 其余 | 执行任务 | 进入工具闭环或 RPA 流水线 |

### 2.1 CHAT_ONLY 规则

- 去空白后 **> 100 字** 才启用（短指令不受影响）；
- 含 ``` 代码围栏 → 不算纯聊天；
- 含命令式短语（`帮我写 / 请生成 / 立刻运行 …`）→ 不算纯聊天；
- 含「动词 + 交付物」（`生成一个贪吃蛇游戏`）→ 不算纯聊天；
- 其余（技术说明、架构讨论、长段提问）→ `CHAT_ONLY`。

命中后由 `devmode.chatOnly()` 处理：调用网关纯文本回复，日志打印
`[CHAT] 意图判定：CHAT_ONLY … → 仅对话，不写文件、不编译`。

## 3. 工具注册表（Tool Registry）

`app/src/stores/toolRegistry.ts` 把本地能力包装成带 schema 的统一工具。

### 3.1 数据结构

```ts
interface ToolSpec {
  name: string;
  description: string;
  args: Record<string, { type: "string"|"number"|"boolean"; description: string; required?: boolean }>;
  available: boolean;   // false = 平台未接入，调用返回 TOOL_UNAVAILABLE
}

interface ToolResult {
  ok: boolean;
  tool: string;
  data?: unknown;
  error?: { code: ToolErrorCode; message: string };
  elapsedMs: number;
}
```

`executeTool()` 是唯一执行入口：参数错误、工具不可用、异常全部收敛为 `ToolResult`，绝不向上抛。

### 3.2 内置工具

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `list_dir` | 列出源码文件 | 只返回源码扩展名 |
| `read_file` | 读取单文件 | 后端白名单校验 |
| `grep` | 正则搜索源码 | 受 `maxBytes` 预算限制 |
| `syntax_check` | `g++ -fsyntax-only` 快检 | 不能替代完整编译 |
| `write_file` | 整份重写入口文件 | 自动备份 |
| `apply_patch` | SEARCH/REPLACE 补丁 | 三级匹配，全有或全无 |
| `compile` / `build` | 触发本地构建 | **前置校验：目录非空 + 入口文件存在** |
| `finish` | 结束循环并总结 | 成功即收尾 |
| `check_env` / `install_env` | 环境自检 / 静默安装 | 下载器有白名单与体积上限 |
| `analyze_ui_style` | UI Cloner 提取设计令牌 | 10s 前端超时 |
| `auto_install_exe` | 本机 EXE 封装为插件 | 多候选需用户确认 |
| `scavenge_skill` | GitHub 搜能力缺口 | 黄卡允许 / 拒绝 |
| `prompt_search` | prompts.chat 提示词库 | 纯 HTTP、免 Key |
| `open_app` / `move_file` / `delete_entry` | OS 级操作 | 全路径拦截 + 二次确认 |
| `read_self_source` / `apply_self_patch` / `rollback_self_patch` | 源码自举 | 需开发者模式显式开启 |
| `ask_user` | 澄清 | 尚未接入，返回 `TOOL_UNAVAILABLE` |

### 3.3 编译前置校验

`assertBuildable(root, type)`：

1. `api.readProjectSources(root)` 读取 `src/` 源码；
2. 没有源码 → 抛 `NO_SOURCE_CODE`，消息 `当前目录为空，请先生成代码`；
3. 缺少该类型的核心入口文件 → 抛 `NO_SOURCE_CODE`：
   - cpp17：`src/main.cpp`（任意 C/C++ 源码）
   - python：`src/main.py`
   - web_exe / html_apk：`src/index.html`
4. 校验通过才调用 `api.startBuild()`，绝不提前调用底层编译器。

## 4. 模型工具循环（toolLoop）

入口：`app/src/stores/toolLoop.ts` → `runModelToolLoop(opts)`。

### 4.1 一轮循环

```
模型返回 tool_calls
 → 参数救援（salvageToolCalls / rescueArguments）
 → 逐个执行工具
     ├─ compile/build 且本会话未写码 → 结构化拦截（NO_SOURCE_CODE）
     ├─ executeTool() → ToolResult
     ├─ 结果截断后以 OpenAI tool 消息回灌
     └─ finish 成功 → 直接收尾
 → 模型继续，直到 final / max_turns / tool_error / needs_user / chat_failed
```

### 4.2 停止原因

| stopReason | 含义 |
|---|---|
| `final` | 模型给出最终文本 |
| `max_turns` | 达到往返上限（默认 6，最大 16） |
| `tool_error` | 连续失败过多 / 自动构建推进失败 |
| `needs_user` | 工具不可用或用户拒绝安装技能 |
| `chat_failed` | 模型通道异常或空回复 |

### 4.3 `expectBuild` 自动推进

当任务需要产物（EXE）时置 `expectBuild: true`：

- 模型写完源码却提前 `final`（未调用 `compile`）→ 平台自动推一轮「请立即 compile」；
- 最多自动推进 2 次；
- 仍不编译 → `tool_error`，明确告知「无法自动完成构建」。

### 4.4 计划跟踪

`createPlanTracker()` 从回复中的 ```plan 围栏抽取计划，做版本递增、diff、trace 与左栏日志推送。

## 5. 开发者模式执行链

`app/src/stores/devmode.ts`：

```
generateWithTools(req)
 ├─ isChatOnlyIntent  → chatOnly()           // 纯聊天
 ├─ isAnalyzeIntent   → generate()           // 分析，纯文本
 └─ 执行任务
      ├─ requirement.analyze()
      ├─ project.ensureAuto()
      ├─ api.prepareProjectSrc()
      ├─ runModelToolLoop({ expectBuild: true, chat: devChatWithTools })
      ├─ loop.ok?
      │   ├─ 否 → 回退 generate()
      │   └─ 是 → 会话内是否有成功 write_file / apply_patch？
      │            ├─ 否 → 展示文字，跳过编译，return
      │            └─ 是 → preview.set() → build.start() → waitBuildDone()
      └─ 编译失败 → isNoSourceBuild() ? 友好气泡 : 红字日志
```

### 5.1 纯聊天（CHAT_ONLY）

- 不建目录、不 `prepareProjectSrc`、不启动 toolLoop、不写文件、不编译；
- 只调用 `api.generateDevCode()` 拿文字回复；
- 终端打印 `[CHAT] …` 与「本轮未生成代码，也未触发编译」。

### 5.2 无落盘不编译（本次修复）

工具循环成功但**没有任何成功落盘步骤**时：

- 不调用 `build.start()`；
- 展示模型最后一轮文本；
- 日志：`[CHAT] 本轮没有 write_file / apply_patch 落盘成功，已跳过编译（不调用编译器）`；
- Toast：`本轮没有生成代码，未触发编译`。

## 6. 编译门禁矩阵

| 场景 | 拦截位置 | 结果 |
|---|---|---|
| 模型没写码就调 `compile` | `toolLoop` | `NO_SOURCE_CODE`，不执行工具 |
| 目录为空 | `toolRegistry.assertBuildable` | `NO_SOURCE_CODE`，不调 `startBuild` |
| 缺 `src/main.cpp` / `index.html` | `toolRegistry.assertBuildable` | `NO_SOURCE_CODE` |
| 循环结束但无落盘 | `devmode.generateWithTools` | 跳过可见构建 |
| 绕过前端直接调 `start_build` | Rust `start_build` | `PROJECT_NO_SOURCE` |
| 类型与磁盘源码不符 | Rust `start_build` | 强制改类型或拒绝 |

## 7. 专业模式执行链（agent）

`app/src/stores/agent.ts` 是「无脑执行器」：

```
routeAndSend()
 → 技能挂载 + Prompt 组装（约束 / 上下文 / RAG）
 → webchat.sendPrompt()（RPA 填 Prompt）
 → 等待 web-ai-code
 → ingest.apply() → writeCode
 → syntaxCheck 门禁
 → build.start()
 → 成功 → 探针 / 测试；失败 → squash_errors → 回传网页重试（≤5 轮）
```

降级链：RPA 30s 超时 → API 兜底 → 本地正则压缩报错。

## 8. 自愈与仲裁

| 角色 | 文件 | 作用 |
|---|---|---|
| Guardian | `stores/guardian.ts` | 超时 / 连续报错熔断 |
| Healer | `stores/healer.ts` | 自举修复（需总控授权 + 自举开关） |
| Orchestrator | `stores/orchestrator.ts` | 唯一仲裁入口：彻底中止或降级重试 |

铁律：
1. 网络 / 超时类原因属于外部瞬态，**不得**触发 Healer 改码；
2. 只有代码 / 编译受损才授权自愈；
3. 中止时清空全部排队重试，状态机回 `idle`。

## 9. 本次 Bug 修复摘要

**现象**：在开发者终端粘贴技术分析文本，系统直接触发 `[BUILD]` 并报「找不到 main.cpp」。

**根因**：
1. 长文本未被判定为纯聊天，进入工具闭环；
2. 工具循环没有落盘成功，但循环结束后仍无条件执行 `build.start()`；
3. `compile` 工具缺少基于磁盘源码的前置校验。

**修复**：
1. `requirement.isChatOnlyIntent()` → `CHAT_ONLY` 只对话；
2. `toolRegistry.assertBuildable()` → 空目录 / 缺入口文件返回 `NO_SOURCE_CODE`；
3. `toolLoop` 的 `compile/build` 门禁统一为 `NO_SOURCE_CODE`；
4. `devmode.generateWithTools()` → 本会话无落盘则跳过可见构建；
5. Rust `start_build` → web_exe / html_apk 也补上 `PROJECT_NO_SOURCE` 硬断言。

## 10. v8.2 交互边界与预览链路

### 10.1 「+」按钮与「新建项目」边界

开发者模式输入框「+」与左栏「新建项目」严格分工（测试用例锁死）：

| 入口 | 能做 | 绝不做 |
|---|---|---|
| 输入框「+」 | 选择目录 / 文件作为**本次请求的操作对象**，拼入请求上下文做分析或指定操作 | 不修改 `project.root`、不生成项目骨架、不触发目录创建 |
| 左栏「新建项目」 | 生成全新项目目录与骨架，切换当前构建项目 | — |

### 10.2 全链路预览与打开

```
聊天流文本 → 路径正则识别 → 渲染可点击胶囊
  ├─ 图片：就地内联展开 → 点击进 FilePreviewHost 全屏 Lightbox
  ├─ 文本 / 代码：FilePreviewHost 只读面板（语法高亮）
  └─ exe / apk / 其它：commands::fs::open_local_path 调系统默认程序
输入框附件胶囊：图片显示缩略图，点击预览
产物列表：图片悬停缩略图 + 👁 放大 + 📂 reveal_local_path 定位
```

安全约束：预览 / 打开均走 `commands/fs.rs` 白名单路径校验；图片 >12MB 或二进制文件引导改用系统程序打开。
