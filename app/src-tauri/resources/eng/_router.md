---
name: eng_router
description: 工程流程总路由器：先识别任务类型（写新功能 / 修 Bug / 评审 / 安全 / 架构 / 术语 / 验收 / 方案压力测试 / C++ 规范 / 大文件拆分 / 代码库级 Issue 端到端解决），再只加载最匹配的 1–3 个工程流程技能（共 12 个：tdd / debugger / code-review / security-review / codebase-design / codebase-issue-solver / domain-modeling / improve-codebase-architecture / verification-loop / grilling / cpp-coding-standards / qt-cpp-split-tu）。
displayName: 工程流程技能路由
---

# 工程流程技能路由（Engineering-Process Router）

本技能包把 12 个工程流程纪律技能（源自 fusion-core Agent 内核，已转为平台原生技能包）收敛到一个入口。
它的价值不是"多一套流程"，而是把"怎么干活"从"模型凭心情即兴"变成"按任务类型锁定纪律、按需加载"。

## 铁律（违反任意一条都算失败）

1. **先判任务，再动手**：任何写代码 / 修 Bug / 评审 / 安全 / 重构 / 验收类请求 → 先按下方任务指纹判类型，再读技能。
2. **只加载 1–3 个**，按 `主纪律 → 配套纪律` 的顺序。绝不一次塞进 4 个以上（会互相稀释、上下文爆炸）。
3. **加载方式**：输出元动作 `{"action":"load_tool","tool_id":"<id>"}`，或正文写 `[技能:<id>]`。id 一律取下方索引里的原样字符串。
4. **纪律不凭记忆**：读到的技能正文里有明确判据（如 debugger 的「意图闸门」、security-review 的「可利用性证明」）以正文为准；正文没覆盖到的地方才退回通用工程常识。
5. **不让技能互抢**：同一动作若两个技能都管（code-review vs security-review 都看 diff），按任务类型二选一——用户要"正确性/可维护性"走 code-review，要"漏洞/安全"走 security-review；两边都要就都加载，但报告分开。
6. **验收闭环**：改完代码的任务（tdd / debugger / 重构）收尾时优先考虑挂 verification-loop 跑一遍六阶段门禁，再交付。

## 任务指纹（先看用户要什么，再判纪律）

| 用户要 / 任务里出现 | 主纪律（先加载） | 配套（按需） |
|---|---|---|
| 「写新功能 / 加特性 / 实现」+ 想要可靠 | `tdd` | `codebase-design`（要定接口时） |
| 「修 Bug / 报错 / 崩溃 / 定位根因 / 采集运行时证据」 | `debugger` | `verification-loop`（收尾验收） |
| 「评审 / review / 看 MR / PR / commit / diff」 | `code-review` | `cpp-coding-standards`（C++ 代码时） |
| 「安全 / 漏洞 / 注入 / 越权 / 加固 / 攻击面」 | `security-review` | — |
| 「设计接口 / 拆模块 / 定职责边界 / 重构结构」 | `codebase-design` | `domain-modeling` |
| 「统一术语 / 写 GLOSSARY / 业务概念对齐 / 定领域边界」 | `domain-modeling` | — |
| 「扫一遍架构 / 找重构机会 / 出架构改进清单 / 架构优化」 | `improve-codebase-architecture` | `codebase-design` |
| 「改完功能要验收 / 出 PASS-FAIL 报告 / 质量门禁 / 发布前体检」 | `verification-loop` | — |
| 「拷问我的方案 / 这计划经得起推敲吗 / 压力测试想法」 | `grilling` | — |
| 「写 / 评审 / 重构 C++ 代码」+ 要现代规范 | `cpp-coding-standards` | `code-review` |
| 「这个 .cpp 上千行太乱 / 按主题拆成多个编译单元」 | `qt-cpp-split-tu` | `cpp-coding-standards` |
| 「端到端把这个工程 Issue 修好 / 重构这个模块 / 看懂这个十万行库 / 定位该改哪」 | `codebase-issue-solver` | `debugger`（要采集运行时证据时）/ `verification-loop`（收尾验收） |
| 「做个游戏 / 修玩法 / 调物理 / 游戏引擎」 | —（不走本路由） | 转交 `gamedev_router` |

## 技能索引（11 个，id 原样）

| id | 一句话 | 何时读 |
|---|---|---|
| `tdd` | 测试驱动开发：红-绿-重构循环，先写测试再写码 | 新功能 / 修 Bug 想要测试兜底 |
| `debugger` | 复杂可复现问题的运行时取证闭环：假设→插桩→复现→最小修复→验证 | 修 Bug / 定位根因（仅描述症状不够时） |
| `code-review` | 通用代码评审：正确性 / 可维护性 / 性能 / 测试 / 结构 | 评审 MR / PR / commit / diff |
| `security-review` | 安全评审：只报可证明可利用的风险，右侧行号 + 范围形式 | 安全 / 漏洞 / 攻击面 |
| `codebase-design` | 深模块设计：小接口藏大行为，落干净接缝，可测 | 定接口 / 拆模块 / 重构结构 |
| `codebase-issue-solver` | 代码库级工程 Issue 解决器：自主索引十万行 + 深度重构 + 端到端 Issue 闭环（复现→定位→最小修复→多关验证→提交→产物） | 端到端修工程 Issue / 看懂大库 / 深度重构 |
| `domain-modeling` | 领域建模：梳理业务术语、写 GLOSSARY.md、定领域边界 | 术语 / 概念对齐 |
| `improve-codebase-architecture` | 架构摩擦扫描，提案"加深模块"的重构机会 | 架构改进清单 / 优化 |
| `verification-loop` | 六阶段验收：build / type-check / lint / 测试覆盖率 / 安全 grep / diff 复核 → PASS-FAIL 报告 | 发布前 / 质量门禁 |
| `grilling` | 穷追拷问：对计划连续追问、压力测试，逼出更扎实方案 | 方案需验证是否经得起推敲 |
| `cpp-coding-standards` | C++ Core Guidelines（C++17/20/23）：类型 / 资源 / 不可变 / 清晰 | 写 / 评审 / 重构 C++ |
| `qt-cpp-split-tu` | Qt6/C++ 大文件按主题拆多编译单元，类定义不动、方法体原样迁移 | 大 .cpp 拆分 |

## 反模式（别犯）

- **一次挂 5 个**：会把每次请求都背上全部纪律的 frontmatter，上下文爆炸。只按指纹取 1–3 个。
- **不判类型就全挂**：用户只是"修个 Bug"，不必挂 code-review / security-review / grilling。
- **拿本路由当执行层**：本路由只负责"选纪律"，真正干活靠读到的技能正文 + 既有工具（run_test / 构建 / 测试）。
- **游戏任务误入**：游戏开发请求应转 `gamedev_router`，本路由不管引擎 / 物理 / 玩法。
