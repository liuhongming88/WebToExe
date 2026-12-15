# 🏭 WebToExeLhm AI 软件工厂

> **WebToExeLhm: An all-in-one AI software factory that turns plain text into standalone Windows executables.**
>
> Zero-setup, fully automatic. One prompt → C++ / Python / H5 app compiled into a runnable `.exe` — with an Ed25519-signed auto-updater.

一句话生成并编译本地软件。零环境、全自动，支持 C++ / Python / H5 极速出包！

> **当前仓库版本：V9.3.1（2026-12-15；秒回层、自动任务增强、exe 插件拖入、功能盘点、版本全仓统一 9.3.1）**

> 📚 **Code Wiki（完整结构化文档）**：[docs/code-wiki/README.md](docs/code-wiki/README.md)

## ✅ V9.0 收尾六项（已落地，可核验）
1. **远程任务接真总控**：手机 `task:start` → 本机 `remote://task` → `orchestrator.dispatch` → `remote_task_result` 回执；执行日志经 `remote_task_progress` 实时流式回传手机端；仅超时才降级 g++ 兜底，并在手机端如实标注「降级」。
2. **托盘队列覆盖全任务**：写码 / 分析 / 对话也出入队列；后端 `tray_queue.json` 启动恢复「最近完成」；设置页可看运行 / 排队 / 最近完成并清理。
3. **自定义外部 MCP Server**：名称 + 命令 + args + env 注册，结构化写入 `plugin.json`，与内置预设同构走 tools/list、tools/call；支持删除并清理路由缓存。
4. **圆桌开关与日志回放**：开关从仅中栏小按钮上移到设置页（与中栏共用同一持久化值）；圆桌日志可按会话顺序逐条回放。
5. **剪贴板范围 / 通知策略 / 断点续跑**：侦测范围（关 / 仅代码 / 代码+网址 / 全部）由后端过滤；通知支持「完成即通知 / 仅失败通知」；高级设置列出未完成检查点，可继续或删除。
6. **版本与大屏口径统一**：产品版本统一 `V9.3.1`（工程语义版本 `9.3.1`）；大屏工具数 / 网关路由数 / MCP 预设数由 `scripts/gen-qa-stats.mjs` 从代码统计。
7. **新领域闸门**：Builder 暂不开放；Rust / Go / Java 等未接入语言直接返回 `UNSUPPORTED_LANGUAGE`，明确提示「当前仅支持 C++ / H5 / Python / APK」，不偷偷改写成 C++。

## 🚀 V9.0 免费算力巡航引擎（工作区已实现）
- **全网雷达**：后台每 6 小时搜 GitHub/Gitee 的 `free-api` / `llm-proxy`，解析 README 的 BaseURL/Key，`/v1/models` 探活后自动并入免费池。
- **自动领取**：在网页 AI 窗口静默点击「领取」，回传额度；页面暴露 BaseURL/Key 时探活并自动合成 API 配置（DPAPI 加密）。
- **防 402/429 巡航调度**：402 欠费长冷却 30 分钟、429/5xx 短冷却 5 分钟，自动切下一个健康节点，绝不把底层错误抛给用户。
- **极客控制台**：扩展中心「🚀 巡航引擎」实时展示今日新池 / 已领额度 / 健康节点 / 冷却事件流。
- **L6 账本常开**：L6 开关只控制强制预算/反思，关闭时仍记录每任务轮次/Token/金额；设置页新增近 24h 消耗汇总。

## 🚀 V8.2.0 本版重点
- **统一算力调度台 × 极客保险箱**：两套 UI 绝不合并但数据彻底同源——私有源保存即热重载同步调度列表，私有节点专属标识；私有优先调度，429 / 超时自动降级内置免费池
