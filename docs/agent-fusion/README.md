# Agent 资产抽取与融合（agent-fusion）

把本机已装智能助手的 **Agent 层资产**（角色设定、技能、命令流程、规则 SOP、记忆口径、工具用法）抽出去重，合并成一个自研内置 Agent 骨架；**模型内核本轮不接**，后续再挂。

## 一、来源与边界

| 来源 | 性质 | 本轮处理 |
|---|---|---|
| Trae CN（`.trae-cn`） | 带工具的完整 Agent | 抽取用户技能、内置技能、纯文本提示词、用户画像快照 |
| Qoder CN（`.qoder-cn`） | 带工具的完整 Agent | 抽取技能、Agent 定义、44 条工程/环境记忆规则、市场技能提示词 |
| WorkBuddy（`.workbuddy`） | 带工具的完整 Agent | 抽取技能、记忆、内置模式片段（主循环/交互/工具/任务/呈现/记忆/A2A） |
| `.agents/skills`（共享库） | 六处 junction 的共同真身 | 整库抽取一份，去重底座 |
| 豆包 / DeepSeek / DSH | 纯模型端点 | Agent 层无资产，不参与合并；后续只作模型/网关接入 |

**明确不拷贝**：模型权重、厂商调度循环、云端沙箱、账号/登录态/Key/额度；会话日志、工具结果、快照、缓存、二进制运行时、node_modules、第三方许可；内嵌在二进制里的全局人格提示词（除一份 mini-app 纯文本 prompt 外，本地未发现可拷贝文本）。

## 二、目录结构

```
docs/agent-fusion/
├── README.md                  # 本文件
├── manifest.json              # 文件级清单：来源路径、落盘路径、字节数、状态（copied / duplicate）
├── scripts/
│   ├── extract.ps1            # 从三家本地目录抽取 source/ 并生成 manifest.json
│   └── build-index.ps1        # 扫描 source/ 下 SKILL.md 生成 fused/skills-index.json
├── source/                    # 原样快照（保留来源，未改写）
│   ├── trae-cn/  skills · builtin-skills · prompts · memory
│   ├── qoder-cn/ skills · agents · memory · marketplace
│   ├── workbuddy/ skills · memory · builtin-fragments（仅最新版本 + prompt 层）
│   └── shared/   skills（.agents/skills 公共底座，含 hypit 真身）
└── fused/                     # 融合产物（去重归一化后的 Agent 骨架）
    ├── AGENT.md               # 融合 Agent 定义：身份/内核槽位/规则挂载/工具占位/边界
    ├── skills-index.json      # 101 项技能归一化索引（vendor / category / binding / source）
    ├── brains/                # 大脑层：三家 Agent 运行时内核的定位与契约解剖（非提示词）
    │   ├── README.md          #   三家大脑位置/形态/可读性对比 + 融合结论 + 最小闭环
    │   └── workbuddy-brain-map.md  # WorkBuddy 运行时契约：21 服务 / 143 事件 / 562 类型
    ├── rules/                 # 蒸馏合并后的行为规则（8 份）
    └── personas/              # 角色分身定义
```

## 四、大脑层（2026-11-27 补充）

首轮只抽了提示词与技能，属于 Agent 的"皮"。真正的**大脑**在安装包里：三家都是 Electron 应用，agent 运行时以 JS 形式存在（非加密）。

| 产品 | 内核包 | 规模 | 形态 | 可读性 |
|---|---|---|---|---|
| WorkBuddy | `@genie/agent-harness` | 838 文件 / 47 MB / 29 模块 | 模块化 JS，未混淆 | **高** |
| Qoder CN | `@qoder-ai/qoder-cn-agent-sdk` | 213 文件 / 41 MB，核心 34 MB obf.mjs | 混淆 | 低 |
| Trae CN | `ai-completion` + `byted-solo.builtin-mcp` | extension.js 3.8 MB + computer-use-mcp | VSCode 扩展压缩 JS | 中 |

结论：**不能三个字节码拼一个**（运行时对象模型不兼容）；**能一套契约规格 + 自研内核**。详见 `fused/brains/README.md`。

取证脚本：`scripts/asar-read.mjs`（asar 只读解析）、`scripts/export-brain-map.mjs`（把 host-api.json 导成结构图）。

## 三、入库范围

- **入库**：`README.md`、`manifest.json`、`scripts/`、`fused/`（融合产物）。
- **不入库**：`source/` 原始快照（已在 `.gitignore` 排除）；本机重跑 `scripts/extract.ps1` 即可重建。`manifest.json` 记录的来源/落盘路径作为溯源索引保留。

## 四、资产统计（本轮抽取后实测）

- 落盘文件：1009 个，约 7.95 MB；登记 junction 重复副本 291 个（未拷贝，指向 shared 真身）。
- 来源分布：trae-cn 77 · qoder-cn 83 · workbuddy 618 · shared 231。
- 技能索引：101 项 —— 纯方法论 26 · 本机工具 31 · 厂商绑定 44。

## 五、复现方式

```powershell
# 1. 抽取 source/ 与 manifest.json（先清空 source/ 重跑）
powershell -NoProfile -ExecutionPolicy Bypass-File scripts\extract.ps1
# 2. 重新生成技能索引
powershell -NoProfile -ExecutionPolicy Bypass-File scripts\build-index.ps1
```

> 脚本需以 UTF-8 BOM 保存（Windows PowerShell 5.1 按 ANSI 读无 BOM 中文脚本会解析错位）。

## 六、去重说明

- `hypit` 在 `.trae-cn` / `.qoder-cn` / `.trae` / `.qoder` / `.codebuddy` / `.openclaw` 六处均为指向 `C:\Users\Administrator\.agents\skills\hypit` 的 Junction，只在 `source/shared/skills/hypit` 保留一份真身，其余登记为 duplicate。
- WorkBuddy 内置插件存在两个版本目录，只取最新版（5.11.3）；旧版（5.11.2）不拷贝。
- 跨厂商同名/同主题技能（如多套海报设计、前端设计）暂未做正文级合并，先在索引里并列标注；融合定稿阶段再按主题归并。

## 七、后续步骤

见 `fused/AGENT.md` §9：先复核技能绑定归类 → 纯方法论技能挂入技能库 → 接模型内核拼提示词与工具 → 记忆三层映射与多智能体通道接通。
