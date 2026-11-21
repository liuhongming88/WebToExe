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
4. **卡片展示**：扩展中心已能显示标题/版本/描述；`metadata.summary` 未解析（避免加字段动 `SkillMeta` 契约，收益低）。
