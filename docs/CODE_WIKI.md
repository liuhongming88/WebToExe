# WebToExeLhm Code Wiki · 入口

> 本页只做**指路**，不再维护正文。历史上这页写过 9.0.1 版正文，已落后两个大版本（9.3.2），
> 为避免继续漂移，正文统一由下表的权威文件承载。

## 权威文档（按阅读顺序）

| 想知道什么 | 读这里 |
|---|---|
| **一张图看全貌**（架构 / 模块职责 / 关键类与函数 / 依赖 / 运行方式） | [`code-wiki/Code-Wiki-V9.3.2.md`](code-wiki/Code-Wiki-V9.3.2.md) |
| 分章专题索引（01 架构 … 14 V9.3 新系统） | [`code-wiki/README.md`](code-wiki/README.md) |
| 产品能做什么 + 已知缺口 / 半截功能 | [`FEATURE_SUMMARY.md`](FEATURE_SUMMARY.md) |
| 问题分级、优化方案（P0/P1/P2）与进化方向 | [`code-wiki/优化方案与进化方向-V9.3.2.md`](code-wiki/优化方案与进化方向-V9.3.2.md) |
| 待接线 / 已明确不做的能力台账 | [`ROADMAP.md`](ROADMAP.md) |
| 协作与验证约定（红线 / 三关 / FFI / 异步 IO） | [`../AGENTS.md`](../AGENTS.md) |
| 质量底账（测试数 / 工具数 / IPC 数） | [`../app/src/data/qa-stats.json`](../app/src/data/qa-stats.json)（`npm run qa:stats` 生成） |

## 数字口径规则（防漂移）

- **唯一权威**：`app/src/data/qa-stats.json`。任何文档里的测试数 / 工具数 / IPC 数 / 代码行数都必须指向它，不要在别的文档里复制硬编码数字。
- 版本号唯一：`9.3.2`（产品口径 `V9.3`）。改版本时全仓同步，见 `AGENTS.md` §0。

## 本页历史的「已知最大缺口」（2026-11-27 记录，状态已在 ROADMAP 更新）

1. 多端协同主脑桥只发 ack + 编译 Hello World —— **已闭合**（V9.0 远程任务接真总控：`task:start` → `remote://task` → `orchestrator.dispatch` → `remote_task_result` 回执）。
2. Rust / Go / 嵌入式只有技能模板、没有构建器 —— **有意保留**：`UNSUPPORTED_LANGUAGE` 明确拒绝，不偷偷改写成 C++（见 ROADMAP）。
3. 编译参数 TOML 档位仍是 TODO —— 见 ROADMAP（待接线）。
4. README / FEATURE_SUMMARY / dashboard 版本与数字过期 —— **本次已收敛**：统计口径指向 `qa-stats.json`，版本统一 9.3.2。

## 历史版本

- v5.1.1 旧 Wiki：[`code-wiki/archive-v5.1.1/`](code-wiki/archive-v5.1.1/)
- 旧 Code Wiki 正文（9.0.1，2026-11-27 快照）：见本文件 git 历史（`git log -- docs/CODE_WIKI.md`）
