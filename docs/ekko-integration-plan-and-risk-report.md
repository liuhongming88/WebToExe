# Ekko 集成实现路线图与四维风险报告（Task #48）

> 汇总结论：对 Ekko Studio 两项能力（computer_use → OS Skill、image-gen → generate_image）的
> 封装设计已定稿（见 `docs/ekko-computer-use-os-skill-design.md` + `docs/ekko-image-gen-tool-design.md`）。
> 本报告给出**实施路线图**、**四维风险**、**与现有 V6.6 能力的关系**、**对 10 MB 轻量客户端的影响结论**，
> 并给出明确的 **Go / No-Go 建议**。

---

## 0. 一句话结论

> **「Ekko 不是用来打包成 EXE 的，是用来武装 AI 员工的」——成立。**
> 但 `computer_use` 的 30 MB 原生依赖 + V6.6 强制安全网关已移除，使「优先攻克 computer_use」需要
> **分阶段、默认关闭、可回退**：先做 skill 插件封装（轻、零风险），把 Cua 原生包做成**独立可选包**，
> 待安全网关回迁后再默认启用。image-gen 同理：图像 Provider 独立插件 + `enabled:false`，免费图像端点实测确认后才开放。

---

## 1. 实施路线图（分阶段，每阶段可独立交付 / 回退）

### 阶段 A：computer_use → OS Skill 插件（核心）
- **A1 契约与骨架**：`packages/os-computer-use/` 建 `plugin.json`（§3 设计）+ `index.mjs` 空实现（5 个 method 桩），过 `plugin_runtime.rs` 预检。
- **A2 原生依赖打包**：`npm i @trycua/cua-driver@0.35.4 --include=optional`，只留 `win32-x64-msvc` 平台包（29.1 MB），其余平台包删除；产出 zip 技能包。
- **A3 动作机移植**：`index.mjs` 实现 `status/listTools/describe/call/close`，`call` 强制「先 describe 后 call」+ managed 参数拦截 + `validateInputTarget` 无目标拦截 + `delivery_mode` 默认 background。
- **A4 安全校验**：`launch_app` 并入 `OPEN_WHITELIST`；截图写盘经 `guard_path` 前缀校验；`check_permissions` 强制 `prompt:false`。
- **A5 注册**：`plugins.rs` 内置枚举追加 `os-computer-use`（`enabled:false`）；`toolRegistry.ts` 注册 `computer_use` 工具。
- **A6 技能桥接**：`skills/os-computer-use/manifest.json` + `prompt.md`（从 `computer-use.md` 216 行精简），`[技能:os-computer-use]` 注入主脑。

**阶段 A 验收**：`cargo check` + `vue-tsc` 全绿；`call_plugin_method(os-computer-use, listTools)` 返回 11 READ + 14 INPUT 工具；未启用时 `enabled:false` 不影响主脑启动。

### 阶段 B：image-gen → generate_image（独立，与 A 无耦合）
- **B1 插件**：`packages/provider-image-gen/` `plugin.json` + `index.mjs`（§2.2 设计），读 `data/provider.json` + `IMAGE_API_KEY` 环境变量。
- **B2 注册**：`toolRegistry.ts` 注册 `generate_image`，`executeTool` 加分支路由到插件。
- **B3 安全**：`guard_path` 输出前缀校验 + 只读 env key + 上游错误透传。
- **B4 免费实测**：`free-model-radar` 实测硅基流动/智谱免费图像端点，确认后写默认值并启用。

**阶段 B 验收**：配置 provider.json 后 `generate_image(mode=text, prompt=...)` 返回 `output_paths` + `output_verified:true`；未配置返回 `missing_image_provider`。

### 阶段 C：安全网关回迁（前置条件，非本任务范围）
- C1 把 `computer_use:<tool>:<mode>` key 注册进 `PendingOp`（gate.rs）。
- C2 前端 `SecurityGate.vue` 对输入操作二次确认。
- C3 `enabled:true` 默认开启（**仅在 C1-C2 落地后**）。

---

## 2. 四维风险

### 维度 1：体量与依赖 🔴 高
- `computer_use` Windows 端 ≈ **30.4 MB 未压缩**（1.0 主包 + 29.1 原生 + 0.33 ubjs）。
- NSIS 压缩后安装包预计 **+12~18 MB**，直接冲击 10 MB 轻量客户端。
- **缓解**：独立可选包 + `enabled:false` + DLL 懒加载（首次 `call` 才 `import()`）。默认包体不涨。

### 维度 2：安全边界 🔴 高
- ⚠️ **V6.6 强制安全网关（PendingOp/手机端二次确认）已在 V7.0.1 纯净发布移除，代码零命中**。
- 当前仅剩静态铁律（`guard_path` + `delete_entry` confirm 前置 + `OPEN_WHITELIST`）——**无手机端二次确认**。
- **缓解**：以静态铁律为底线 + `computer_use:<tool>:<mode>` key 预留挂点；C 阶段回迁前 `enabled:false`。
- **必须明示用户**：在网关回迁前，系统级操作（click/type_text/键盘）**无手机端二次确认**，仅插件级静态校验。

### 维度 3：技能协议 🟡 中
- Ekko 技能走 `SKILL.md` + `get_system_prompt`；WebToExe 走 `skills.rs` `[技能:xxx]` + `plugin.json` 契约。
- **桥接**：`prompt.md`（runtime=none 纯配置）+ `plugin.json`（runtime=node 可执行），同一 id 关联，零侵入 `brain.rs`。
- 风险：两套协议字段语义差异（SKILL.md 的 `metadata.keywords` vs manifest.json 的 `role/workflow/success_metrics`）——需一次映射。

### 维度 4：兼容性 🟡 中
- Cua SDK **ESM-only**，`plugin_runtime.rs` 用 CJS `require` 拉起 → 需 `new Function('return import(...)')` 保 ESM 动态导入（Ekko `sdk.ts` 已验证此模式）。
- Node 原生绑定 `cua_driver_node_runtime.node` 已随包，无额外编译。
- 跨平台：仅 `win32-x64-msvc` 平台包；macOS/linux 需另装 darwin/linux 包（各 ~30 MB），**暂不支持**，插件在非 Windows 返回明确错误。

---

## 3. 与现有 V6.6 能力的关系

| V6.6 能力 | 现状 | 与 Ekko 集成的关系 |
|---|---|---|
| 能力 1 视觉闭环（enigo 7 命令） | `commands/visual.rs` 已存在（click_at/move_mouse/type_text/key_press...） | **重叠**：Ekko computer_use 是超集（含窗口枚举/截图/无障碍树）。建议**并存**——enigo 用于轻量坐标操作，Cua 用于窗口级/无障碍。二者不互斥。 |
| 能力 4 强制安全网关 | **已移除（V7.0.1 纯净发布）**，零命中 | **矛盾点**：用户要求「接入 V6.6 网关」但网关已不在代码。本方案以静态铁律为底线 + key 挂点，C 阶段回迁。 |
| 能力 5 ToolLoop 安全并发分组 | `toolLoop.ts` 读/写分组存在 | 无需改动：computer_use 作为 `write` 类工具（有副作用）串行执行，天然满足「写永不与读并发」。 |
| wte_shot 截图 | `wte_shot.rs` 保留 | 可被 Cua `get_window_state` 截图替代（更完整），但 wte_shot 无原生依赖，作为降级保留。 |

---

## 4. 轻量客户端影响结论

| 场景 | 默认安装包增量 | 结论 |
|---|---|---|
| 不集成（现状） | 0 | 10 MB 客户端 |
| 内置完整 Cua（6 平台包） | +80~120 MB | ❌ 不可接受 |
| 内置 Windows 仅 x64-msvc | +12~18 MB | ⚠️ 冲击核心优势 |
| **独立可选包 + enabled:false** | **+0（默认不装）** | ✅ **推荐** |

**最终结论**：**保持 10 MB 轻量客户端是底线**。`computer_use` 与 `generate_image` 都以**独立可选插件**交付，默认关闭，用户在主脑需要时显式启用；启用才拉取 30 MB 原生依赖，且 DLL 懒加载。**绝不默认内置**。

---

## 5. Go / No-Go 建议

| 项 | 建议 | 理由 |
|---|---|---|
| 阶段 A（computer_use 插件封装） | **GO（分阶段，先 A1-A3 纯封装）** | 封装形态无风险；30 MB 依赖做成可选包，默认不涨包体。 |
| 阶段 A4-A5（安全校验 + 注册） | **GO（但 enabled:false）** | 静态铁律底线足够，缺手机端二次确认——明示用户，C 阶段补。 |
| 阶段 B（image-gen） | **GO（但 enabled:false）** | 图像 Provider 独立插件，无网关污染；免费端点需实测。 |
| 阶段 C（安全网关回迁） | **前置条件，不默认开启** | V6.6 网关已移除，必须回迁后 computer_use 才可默认启用。 |

**一句话 Go/No-Go**：**「优先攻克 computer_use」可行，但必须以「独立可选包 + 默认关闭 + 静态铁律底线」为前提，且需明示用户 V6.6 网关已移除、系统级操作暂缺手机端二次确认。** 若用户接受该前提 → GO 阶段 A；不接受 → 先回迁安全网关（阶段 C），再启用。

---

## 6. 交付物清单

| 文档 | 内容 |
|---|---|
| `docs/ekko-computer-use-os-skill-design.md` | computer_use → OS Skill 封装设计（依赖集/契约映射/安全边界/体积取舍） |
| `docs/ekko-image-gen-tool-design.md` | image-gen → generate_image 注册设计（toolRegistry/后端对接/免费端点现状） |
| `docs/ekko-integration-plan-and-risk-report.md` | 本报告（路线图/四维风险/轻量客户端结论/Go-No-Go） |

> 三份文档均已落盘于 `docs/`，可直接作为实现蓝图与用户决策依据。
