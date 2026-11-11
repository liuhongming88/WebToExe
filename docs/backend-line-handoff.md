# 后端线交接（plugins / runtime / contract）
## 本轮提交
- 68c31f0：补入 4 个插件源目录 + seed_one_builtin「平台托管」注释（HEAD 编译完整）
- 7c00a73：contract 补 PLUGIN_RESOURCE_EXCEEDED + 错误码语义边界 + kill 后无终态
## 状态
- HEAD = 7c00a73，main 分支
- 工作树干净，仅剩 docs/parallel-4-session-prompts.md（编排文档，归主脑）
- 368 passed / 0 failed / 4 ignored
- 错误码口径已定：超时 = PLUGIN_RPC_TIMEOUT，资源 = PLUGIN_RESOURCE_EXCEEDED，契约 §3.5 写死
## 已知历史缺陷（不修，仅记录）
- 95d98fc 漏提交 plugins/ 源目录，单独 checkout 会编译失败
- 已由 68c31f0 补齐，HEAD 健康
- 95d98fc / cc7ebcb / 68c31f0 / 7c00a73 均未推送
- 不建议 rebase：95d98fc 属于另一条 exe+插件会话线，改写会影响其引用
## 待主脑编排
- docs/task-plugin-permissions.md：权限模型执行点落地，归属待定
- 当前后端线不再接新任务
