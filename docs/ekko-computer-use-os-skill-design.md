# Ekko computer_use → WebToExe OS Skill 封装设计（Task #46）

> 目标：把 Ekko Studio 的 `computer_use` 工具封装成符合 `plugin.json` 契约的 `type="skill"` 插件，
> 让主脑在需要系统级操作时经 JSON-RPC 调用，等价于「@OSWorker 原生系统级技能」。
> 本设计基于对 Ekko 源码（`packages/ekko-agent/src/tools/computer-use/`）与 WebToExe 契约
> （`docs/plugin-contract.md`、`src-tauri/src/plugin_runtime.rs`、`src/stores/toolRegistry.ts`）的逐行核对。

---

## 0. 结论摘要（TL;DR）

1. **封装形态**：`type="skill"` + `runtime="node"` 插件，入口 `index.mjs`，通过现有 `call_plugin_method` JSON-RPC 桥接。**不需要新增前端工具**——复用 `toolRegistry.executeTool` 现有通道即可。
2. **最小依赖集**：仅 `@trycua/cua-driver@0.35.4`（主包 1.0 MB）+ `@ubjs/core`/`@ubjs/node`（0.33 MB）+ Windows 平台包 `cua-driver-win32-x64-msvc`（29.1 MB）。**Windows 端合计 ≈ 30.4 MB 未压缩**。
3. **体积取舍**：30.4 MB 未压缩 → NSIS 压缩后安装包预计 **+12~18 MB**（DLL 压缩率约 40~60%），将冲击「10 MB 轻量客户端」核心优势。**唯一可接受的部署策略**：仅安装 `win32-x64-msvc` 平台包 + DLL **按需懒加载**（首次 `call` 时才 `import()`，非启动即载）。
4. **安全边界**：⚠️ **V6.6 强制安全网关（PendingOp/手机端二次确认）在 V7.0.1 纯净发布中已被移除，当前代码零命中**。本方案以 `os_tools.rs` 的静态铁律（`guard_path` + `delete_entry` confirm 前置 + `OPEN_WHITELIST`）为底线，并**建议**在插件层复用 Ekko `computerUseApproval()` 的 `computer_use:<tool>:<mode>` key 作为独立审批标识，为后续 V6.6 网关回迁预留挂点。
5. **动作机映射**：Ekko 五动作 `status/list/describe/call/close` → 插件 methods `listTools/describe/call/status/close`，`call` 内部强制「先 describe 后 call」的会话约束（防未描述直接盲操作）。
6. **一句话定性**：**「把 computer_use 变成 @OSWorker 的原生系统级技能」成立**，但代价是 ~30 MB 原生依赖与安全网关缺失的双重风险；**建议先做 skill 插件封装（轻、可回退），把 Cua 原生依赖做成可选包，待 V6.6 网关回迁后再默认开启**。

---

## 1. 定位：@OSWorker 的等价路径

WebToExe 源码中 **`@OSWorker` 零命中**（`OSWorker`/`os_worker`/`osWorker` 全仓无结果）。等价调用链为：

```
主脑(agent.ts / agentloop.ts)
  → executeTool(toolSpec, args)          # toolRegistry.ts 统一入口
    → api.<tool>(args)                    # invoke 封装
      → Tauri invoke("call_plugin_method", {pluginId, method, params})
        → plugin_runtime.rs               # JSON-RPC 2.0 over stdio, 每次拉起新进程
          → plugin <entry> (index.mjs)
            → @trycua/cua-driver (native SDK)
```

因此**不需要新增任何前端通道**，只需新增一个合规插件 + 把它的工具注册进 `toolRegistry`（或作为独立 OS 工具直接暴露）。

---

## 2. 依赖集（最小化实测）

实测自 `@trycua/cua-driver@0.35.4`（npm registry 元数据 + 平台包清单）：

| 包 | unpackedSize | 说明 |
|---|---|---|
| `@trycua/cua-driver@0.35.4` | 1,088,822 B（1.0 MB） | 主包，24 文件，ESM-only |
| `@ubjs/core@0.31.0-3` | 304,151 B | 传递依赖 |
| `@ubjs/node@0.31.0-3` | 27,497 B | 传递依赖 |
| `cua-driver-win32-x64-msvc@0.35.4` | 30,554,249 B（29.1 MB） | **Windows 关键**，4 文件 |
| `cua-driver-darwin-*/linux-*` | 各 ~30 MB | 非目标平台，**不装** |

**win32-x64-msvc 实测内容**：
```
cua_driver_sdk.dll              29,920,072 B（28.5 MB）  ← Windows 原生 SDK（uniffi）
cua_driver_node_runtime.node       633,168 B（0.6 MB）  ← Node 原生绑定
package.json                           478 B
node-runtime-NOTICE.md                 531 B
```

> **Windows 端总依赖 ≈ 30.4 MB 未压缩**（1.0 主包 + 29.1 原生 + 0.33 ubjs）。
> macOS 端另有 darwin 平台包（~30 MB），若需跨平台需再 +30 MB，本方案暂不考虑。

**懒加载可行性**：Ekko 的 `sdk.ts` 用 `new Function('return import("@trycua/cua-driver")')` 保 CJS 下的 ESM 动态导入。这证明 **SDK 可在运行期按需 `import()`**，因此插件**不应在模块顶层 require**，而应在首个 `call`/`list` 时才动态加载，实现「装而不载」。

---

## 3. 封装形态：plugin.json

基于 `docs/plugin-contract.md` §2（PluginManifest）与现有样例 `skill-gourmet-ui`：

```json
{
  "id": "os-computer-use",
  "name": "原生系统技能（Cua Computer Use）",
  "version": "1.0.0",
  "type": "skill",
  "author": "WebToExeLhm",
  "description": "通过 @trycua/cua-driver 原生 SDK 操作桌面应用（等价 @OSWorker 系统级技能）。动作机：status/list/describe/call/close。",
  "entry": "index.mjs",
  "runtime": "node",
  "enabled": true,
  "hostMinVersion": "6.0.0",
  "methods": ["status", "listTools", "describe", "call", "close"],
  "permissions": {
    "data": { "read": true, "write": true },
    "network": { "http": true }
  }
}
```

**要点**：
- `type="skill"`（§2.2：skill 类型把「技能 Prompt」升级为「可执行技能」，与既有 `skills/<id>/manifest.json` 纯配置路径并存）。
- `runtime="node"`（§2.3）：宿主用 `node` 拉起 `index.mjs`，走 `plugin_runtime.rs` JSON-RPC。
- `methods` 声明即预检（§2.4）：缺失任一 → `load_failed`，因此**必须列全 5 个动作**。
- `permissions.data.write=true`：Cua 会写截图到 `data/`（`get_window_state` 返回 PNG 需落盘）。
- **不建议 `runtime="builtin"`**：builtin 由宿主内置分支执行、不拉子进程（§2.3 注），但会把 30 MB 原生依赖 + 会话生命周期硬编码进宿主主二进制——违背「依赖隔离」，且 `cargo build` 需要 Node 工具链。**用 node 运行时包，宿主零改动。**

---

## 4. JSON-RPC 契约映射

Ekko `ComputerUseTool`（index.ts）是**会话机**：`sessions = WeakMap<AbortSignal, ComputerUseDriverSession>`，每个 agent run 一个 session，`close` 释放。封装为插件方法：

| Ekko action | 插件 method | 入参 | 语义 |
|---|---|---|---|
| `status` | `status` | `{}` | 连接 + 权限探测（`check_permissions`，`prompt:false`） |
| `list` | `listTools` | `{}` | 返回 `COMPUTER_USE_READ_TOOLS ∪ INPUT_TOOLS` 工具清单 |
| `describe` | `describe` | `{tool}` | 返回该工具 inputSchema（隐藏 managed 参数 `session/_*/screenshot_out_file`） |
| `call` | `call` | `{tool, arguments}` | 执行；**强制先 describe 后 call** |
| `close` | `close` | `{}` | `driver.shutdown()` + `uniffiDestroy()`，释放桌面所有权 |

**call 内部强制约束**（移植自 index.ts）：
1. 会话单例：每个插件进程内只保留一个 `ComputerUseDriverSession`（`WeakMap` 换成模块级单例），`close` 后置空。
2. `described` 集合：`describe` 标记，`call` 时校验 `described.has(tool)`，未描述即报错——**防盲操作**。
3. managed 参数拦截：`isManagedArgument()` 拒绝 `session/_*/screenshot_out_file`——**防越权路径写**。
4. input 目标校验：`validateInputTarget()`——非 `launch_app` 必须提供精确 `pid`+`window_id` 或显式 `desktop` 目标——**防无目标输入**。
5. 默认 `delivery_mode='background'`；`foreground`/`desktop` 需独立审批。
6. 超时：`timeoutMs`（默认 30s，配置项 `timeoutMs`）。

---

## 5. 安全边界（关键风险）

### 5.1 V6.6 强制安全网关现状：**已移除**

`PendingOp`/`emit_confirm`/`security_resolve`/`take_approved_op`/`SecurityGate` 在 `src/` + `src-tauri/src/` **全部零命中**。V7.0.1 纯净发布移除了该功能。当前只剩：

- `security/mod.rs`：路径规范化（`normalize_inside`/`validate_project_root` 等，非审批网关）。
- `commands/os_tools.rs`：静态铁律（`guard_path` 系统根黑名单 + 项目根/用户目录/临时目录允许 + 禁删项目骨架 + `delete_entry` 需 `confirm:true` + `open_app` 白名单）。

### 5.2 本方案的底线策略（不依赖 V6.6 回迁）

1. **读操作（READ_TOOLS 11 个）**：只读，直接放行，但要过 `guard_path` 对**输出路径**做前缀校验（截图写 `data/` 而非任意目录）。
2. **输入操作（INPUT_TOOLS 14 个）**：默认 `background` 可执行，但：
   - `click/drag/type_text/press_key/hotkey/set_value/invoke_menu/move_cursor/scroll/double_click/right_click` → 复用 `computerUseApproval()` 生成 `computer_use:<tool>:background` 审批 key，接入审批流。
   - `foreground`/`desktop` scope、`bring_to_front`/`set_window_frame` → `computer_use:<tool>:foreground`，**必须显式审批**。
   - `launch_app` → 并入 `OPEN_WHITELIST` 白名单校验（复用 `os_tools.rs` 的 `OPEN_WHITELIST`），**绝不透传任意 exe**。
3. **审批链路**：当前无 V6.6 网关，**先落地为插件内 `approval` 检查**（插件启动时读宿主注入的 `permissions`，未授权即返回 `PERMISSION_DENIED`）。待 V6.6 网关回迁，把 `computer_use:<tool>:<mode>` key 注册进 `PendingOp`，前端 `SecurityGate.vue` 二次确认——**预留挂点已设计好，无需改动插件协议**。

### 5.3 不可触碰的操作（硬拒绝）

- 系统权限弹窗（macOS Accessibility/Screen Recording 弹窗）——`check_permissions` 强制 `prompt:false`，绝不触发系统弹窗。
- 任意目录文件写（截图必须落 `data/`，路径经 `guard_path` 前缀校验）。
- 无目标输入（必须 `pid`+`window_id` 或显式 desktop）。

---

## 6. 体积影响与部署取舍

| 场景 | 安装包增量（NSIS 压缩后） | 结论 |
|---|---|---|
| 完整依赖集（6 平台包） | +80~120 MB | ❌ 绝对不可接受 |
| Windows 仅 win32-x64-msvc + 主包 | +12~18 MB | ⚠️ 冲击 10 MB 轻量客户端，**不可默认内置** |
| Windows 仅 x64-msvc + **DLL 懒加载** | +12~18 MB（包体仍涨，但首启无感） | ✅ 折中：装而不载 |
| **独立可选包（推荐）** | **+0**（默认不装，用户按需启用） | ✅ 保住 10 MB 客户端 |

**推荐部署**：把 Cua 原生包做成 **separate 可选包**（`os-computer-use` 插件默认 `enabled:false`，用户在主脑需要系统操作时显式启用，启用时才 `npm install --include=optional cua-driver-win32-x64-msvc`）。这样：
- 默认安装包**不涨**，10 MB 轻量客户端优势保留。
- 启用后才有 30 MB 依赖，且 **DLL 懒加载**（首次 `call` 才 `import()`）。
- 回退零风险：禁用插件即完全卸载原生 DLL。

---

## 7. 适配层：SKILL.md → prompt.md（桥接 get_system_prompt）

Ekko 的 `computer-use.md`（216 行）是给 Agent 的操作规范，WebToExe 的 `skills.rs` 用 `manifest.json`（role/workflow/success_metrics）+ `[技能:xxx]` 按需注入。桥接方案：

1. **纯配置技能**（`skills/os-computer-use/manifest.json` + `prompt.md`）：把 `computer-use.md` 的 6 步工作流压缩成 WebToExe 技能元数据，`[技能:os-computer-use]` 注入主脑 System Prompt，告诉模型「系统操作走 `call_plugin_method(os-computer-use, ...)`」。
2. **可执行插件**（`plugin.json` + `index.mjs`）：真正的原生实现。
3. **两者用同一 id 关联**：技能负责「教模型怎么调」，插件负责「真正执行」。模型看到技能元数据 → 调用工具 → `executeTool` 路由到插件。

> 这样**不改 brain.rs 的 `[技能:xxx]` 加载机制**，只在技能文本里写明调用约定，零侵入。

---

## 8. 实现清单（落地步骤）

1. **依赖打包**：`packages/os-computer-use/` 下 `npm init` + `npm i @trycua/cua-driver@0.35.4 --include=optional`（只留 win32-x64-msvc），产出 zip 技能包。
2. **插件入口**：`index.mjs`（CJS 兼容，`new Function('return import("@trycua/cua-driver")')` 懒加载），实现 5 个 method + 会话单例 + 安全校验（§5）。
3. **契约文件**：`plugin.json`（§3）+ `prompt.md`（§7）。
4. **注册**：`src-tauri/src/commands/plugins.rs` 内置插件枚举追加 `os-computer-use`（默认 `enabled:false`）。
5. **工具注册**：`toolRegistry.ts` 注册 `computer_use` 工具（schema 同 Ekko 的 `definition.parameters`），`executeTool` → `call_plugin_method`。
6. **文档**：更新 `docs/plugin-contract.md` 补充 skill 可执行示例 + `docs/computer-use.md` 操作规范（从 Ekko 移植精简版）。

---

## 9. 风险清单

| # | 风险 | 等级 | 缓解 |
|---|---|---|---|
| 1 | **30 MB 原生依赖**冲击 10 MB 轻量客户端 | 🔴 高 | 独立可选包 + enabled:false + DLL 懒加载 |
| 2 | **V6.6 强制安全网关已移除**，无手机端二次确认 | 🔴 高 | 静态铁律底线 + `computer_use:<tool>:<mode>` key 预留挂点；**必须在报告中明示用户** |
| 3 | Cua SDK ESM-only + Node 原生绑定，runtime 不兼容风险 | 🟡 中 | 用 `@trycua/cua-driver` 官方 node 运行时；`cua_driver_node_runtime.node` 已随包 |
| 4 | 截图落盘路径越权（`get_window_state` 写 PNG） | 🟡 中 | `guard_path` 前缀校验，强制写 `data/` |
| 5 | 无目标盲输入（点击任意位置） | 🟡 中 | `validateInputTarget` 强制 `pid`+`window_id`/显式 desktop |
| 6 | 系统权限弹窗（macOS） | 🟢 低 | `check_permissions` 强制 `prompt:false` |
| 7 | 会话泄漏（多次 call 不 close） | 🟢 低 | 模块级单例 + `close` 释放 + 进程退出自动回收（plugin_runtime 每次拉起新进程） |
