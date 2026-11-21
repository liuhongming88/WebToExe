# 多文件技能包接入（dev-expert-pro）· 设计与落地记录 2026-11-21

## 一、要解决的问题

`dev-expert-pro`（编程专家 Pro）不是单个 .md 提示词，而是 153 个文件、1.24 MB 的知识库：

- 入口 `SKILL.md`（7.6 KB）：执行原则 + 路由表，本身不写知识；
- `references/`：60+ 份专题（鸿蒙 ArkTS/ArkUI、小程序、Java、MySQL、审查、调试、架构…）；
- `scripts/`：`skill_lookup.py`、`project_probe.py`、`build_graph.py`；
- `hooks/`：30 个写入前检查脚本（本次不接执行，只作为后续素材）。

平台接入前的三处硬缺口（代码核实）：

| 缺口 | 现状 | 后果 |
|---|---|---|
| 目录技能只认 `manifest.json + prompt.md` | `get_skills` 目录分支 | 只有 SKILL.md 的包直接不显示 |
| `read_skill` 只读入口 | ext__ 分支只读 SKILL.md / prompt.md | `references/` 里 60 份资料一份也读不到，路由表等于死链 |
| frontmatter 只取 name/description | `parse_skill_frontmatter` | `metadata.displayName/version` 丢失，卡片只剩目录名 |

## 二、架构（先接口，后实现）

### Rust 侧（`skills.rs`，只读、零写入）

| 新增 | 作用 |
|---|---|
| `SkillFrontmatter` + `parse_skill_frontmatter_meta` | 一次解析 name/description/**displayName**/**version**（含 `metadata:` 块，顶层 version 也认）；旧 `parse_skill_frontmatter` 变为薄封装，行为不变 |
| `scan_local_skill_dir` | 本地 `skills/<id>/` 双契约：旧 `manifest+prompt` 优先，否则认 `SKILL.md`；标题用 displayName → name → 目录名 |
| `list_skill_assets(name)` | 列包内可读资料（深度 4、最多 300 条、只文本扩展名、单文件 ≤1 MB），前端/HUD 据此决定读哪份 |
| `read_skill_asset(name, rel)` | 读包内单文件；`rel` 禁绝对路径 / `..` / 控制字符 / 非白名单字符，canonicalize 后必须仍在技能根内（软链也逃不出） |
| `resolve_skill_root` | ext__ 走外部只读目录，其余走本地 `skills/<id>/` |

四个命令已注册：`get_skills`、`read_skill`、`list_skill_assets`、`read_skill_asset`。

### 前端侧（`utils/skillMount.ts`）

- `parseLeadingTags` / `planMount`：只认**输入开头连续的** `@标签`（最多 3 个），`@Architect`/`@Coder`/`@QA`（含中文别名 架构师/码农/质检）→ 角色；`@harmonyos`/`@miniprogram`/`@java`… → 专题；未知标签不认（平台有员工命名空间，不能把 `@张三` 当专题）。
- `extractPrincipleSection`：只抽 SKILL.md 的「执行原则」小节（≤700 字），不搬整篇。
- `composeMountBlock`：拼「判定 + 原则节选 + 专题资料节选 + 资料使用铁律」，默认预算 **2600 字**；超预算先砍资料、再砍原则。
- `loadSkillMount`：唯一读盘出口；本地包优先、`ext__` 兜底；单份资料读失败只跳过，不阻断任务。
- 接线两处：`agent.ts::buildProtocol`（主聊天 / 网页通道）与 `devmode.ts::runOrchestratedLoop`（开发者模式出码），日志以 `[SKILL]` 前缀进执行日志。**无标签时返回空块，行为与接入前完全一致。**

### 为什么不做「让模型自己 read_skill_asset」

网页通道的主脑是外部网页 AI，没有平台工具权限；把"去读某文件"写进 prompt 只会得到一句无法执行的指令（`grill-me` 里 `Call the Skill tool with "grilling"` 就是反例）。所以按需加载落在**平台侧**：命中专题就由平台把正文读进来，模型拿到的已经是内容。

## 三、验证

| 检查 | 结果 |
|---|---|
| `cargo test --lib -- skills` | 20 passed / 0 failed / 2 ignored（含 4 条新增：frontmatter metadata、无 metadata 兼容、SKILL.md 目录包识别、资料路径穿越拒绝） |
| `cargo check --offline` | 通过（仅既有无害 warning） |
| `node_modules\.bin\vue-tsc --noEmit` | 0 错误 |
| `vitest run` | **150 文件 1670 例全过**（新增 `skillMount.spec.ts` 13 例） |

## 四、包落位

- 本地一等公民：`%APPDATA%\WebToExeLhm\skills\dev-expert-pro\`（153 文件 / 1.24 MB），`get_skills` 直接出卡片（标题「编程专家 Pro」、版本 1.1.0）；
- 外部只读副本：`%USERPROFILE%\.agents\skills\dev-expert-pro`（与 Claude Code / Codex 共用约定目录，平台只读）。

## 五、未做 / 待定

1. **`scripts/*.py` 未接执行**：`skill_lookup.py` 需要沙箱调 Python 的通道（当前平台无 Python 工具白名单），本阶段只保证"资料可读"，不保证"脚本可跑"。硬塞执行器会引入新的越权面，需单独设计。
2. **`hooks/` 未接**：30 个写入前检查（UTF-8、密钥扫描、SQL 注入、残留调试码…）属于"新执行层"，与现有 `security/gate.rs` 职责重叠，要合并而不是并行。
3. **`@专题` 深链未做**：如 `@arkui` 现在挂 `arkui/index.md` + `quick-rules/_index.md`，再往下 40 份 API 明细按需读；留给"多轮按需续读"（需要模型可调 `read_skill_asset` 的自家网关通道，网页通道做不到）。
4. **卡片展示**：技能卡片能显示标题/版本/描述；`metadata.summary` 未解析（避免加字段动 `SkillMeta` 契约，收益低）。

## 六、验收复跑（2026-11-21 09:55，读的是装机目录里的真包）

### 1. 真包链路（Rust：`get_skills` → `list_skill_assets` → `read_skill_asset`）

```
[卡片] title=编程专家 Pro version=1.1.0 bytes=7646 packaged=true
[资料] 共 153 个文件，md 112 个
[资料] references/harmonyos.md -> 4026 B
[资料] references/code-generation.md -> 15918 B
[资料] references/execution-safety.md -> 35193 B
[正文] references/harmonyos.md 前 220 字：
# 鸿蒙 / ArkTS / ArkUI
修改鸿蒙应用、排查编译或进行设备验证时读取。此页是工作指引，执行记录才是具体项目的通过证据。
## 内置知识按问题读取
| 编写/修改 ArkUI 页面、组件、状态、布局和导航 | [ArkUI 知识索引](harmonyos/arkui/index.md)…
```

标题来自 `metadata.displayName`、版本来自 `metadata.version`；153 个文件 / 112 份 md 是真实枚举结果——接入前 SKILL.md 那张路由表在平台侧全是死链，现在每一行都读得到。

用例：`skills::tests::live_dev_expert_pro_package`（`#[ignore]`，跑法 `cargo test --lib -- --ignored --nocapture live_dev_expert_pro_package`）。

### 2. 注入演练（前端真实 `skillMount.ts`，只把 IPC 读盘换成 fs 读同一个包）

输入 `@harmonyos 帮我写个带列表的鸿蒙 ArkUI 页面`：

```
[SKILL] 技能包 dev-expert-pro 已就位（入口 3526 字）
[SKILL] 检测到 专题=harmonyos，开始挂载资料
[SKILL] 已挂载 references/harmonyos.md（1972B → 注入 908 字）
```

注入块 1794 字，结构 = 判定（`专题=harmonyos`）+ SKILL.md「执行原则与规则优先级」节选 + 鸿蒙正文节选 + 「资料使用铁律」（API 名/组件名/版本号必须来自资料原文，未覆盖写"未在资料中确认"）。

输入 `@架构师 @coder 重构这块代码` → `检测到 角色=架构师`，挂 `references/karpathy-coding-guidelines.md`（7609B → 注入 908 字）。角色只取第一个命中的标签，coder 被忽略，这是 `planMount` 的既定语义。

### 3. 界面截图与一处事实纠偏

- `shot-main.png`：新构建 `web-to-exe.exe` 主界面（PID 23016）。
- `shot-extension-hub.png`：扩展中心「已安装」11 项插件技能（LINTER / API / PROVIDER / SKILL / TOOLCHAIN）。
- `shot-skill-dropdown.png`：技能选择下拉，可看到 `codebase-design`、`cpp-coding-standards`、`grilling`、`tdd`、`verification-loop` 等 `SKILL.md` 技能包已被识别。

**纠偏**：扩展中心「已安装」是**插件注册表**，不是技能库——`dev-expert-pro` 不会出现在那里；它出现在技能选择下拉（按 id 排序，在 `cpp_qt` 之后），标题显示中文「编程专家 Pro」，版本号只在右键「技能说明」弹窗里出现。

**截图受限（如实记录）**：本次桌面会话的截图面与真实窗口不在同一显示面（`PrintWindow` 能抓到窗口内容，但系统级鼠标/滚轮事件投递不到窗口），所以技能下拉滚不到 `dev-expert-pro` 所在的那几行、也做不了右键说明弹窗。因此卡片元信息与多文件读取改用上面第 1 段真包用例打印，而不是伪造截图。

## 七、技能下拉改造：搜索 + 版本标签（2026-11-21 10:2x）

滚不动列表不是解法，改 UI 更直接。新增 `app/src/composables/useSkillPicker.ts` 作为**两个宿主共用口径**（控制坞 `FloatingDock.vue` + 指令控制台 `DevTerminal.vue`）：

- `filterSkills(list, keyword)`：关键词按空格切词、全部命中才保留（AND），匹配面 = 标题 + id + 描述（`鸿蒙` 只在描述里也能搜到）；空词返回全量、保序。
- `skillVersionLabel(s)`：技能包才显示版本（`v1.1.0`），内置散装 md 不显示占位符。
- 搜索框 sticky 在弹窗顶部，`Esc` 清空；无命中给「没有匹配的技能」。

顺带修掉真机上暴露的一个缺陷：`dev-expert-pro` 同时装在本地 `skills/` 与外部 `~/.agents/skills/` 时，下拉里出现两个「编程专家 Pro」（`dev-expert-pro` 与 `ext__dev-expert-pro`）。`get_skills` 现在统一走 `merge_external()`：`ext__<id>` 的骨架名在本地已存在就跳过，本地优先。Rust 侧 `merge_external_dedupes_same_package` 覆盖该行为。

实测（新构建 `web-to-exe.exe`，PID 14392）：输入「专家」→ 只剩一条 `编程专家 Pro  v1.1.0`；点选后胶囊标题变为「技能：编程专家 Pro」，验证完已切回「自动识别」。

- `shot-skill-search.png` 为搜索「专家」后的截图。

验证：`cargo test --lib -- skills` **21 passed**（新增去重 1 例）；`vitest run` **151 文件 1680 例全过**（新增 `useSkillPicker.spec.ts` 10 例）；`vue-tsc --noEmit` 0 错。提交：`ef394b7`（搜索+版本）、`42f948d`（去重）。
