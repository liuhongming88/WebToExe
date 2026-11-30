# 写盘并发保护（revision / CAS）

## 为什么加

2026-11 真机事故：两个并行会话同时改同一份统计脚本，后写的一方基于「过期的读取结果」整份覆盖，
前一方刚做的改动被静默冲掉，用户无感知。

已有的 `commands/write_guard.rs`（A 级命门守卫）只拦得住「**没读**就覆盖命门文件」，
拦不住「**读了，但读到的是旧版本**」——它只校验「本轮读过没有」，不校验读到的内容还是不是当前内容。

## 现在的语义（CAS：compare-and-swap）

1. **读**：`read_project_files` 返回的每个文件都带 `sha`（磁盘原文 sha256，对完整文件算，不受 code 截断影响）。
   前端 `read_file` 拿到后记进 `stores/writeGuard.ts` 的指纹表（path → sha）。
2. **写**：写工具自动带上指纹——
   - `write_text` → `write_text_file(root, path, content, append, readPaths, expectSha)`
   - `write_file` → `write_code(..., readPaths, expectShas)`
   - `apply_patch`（补丁分支）→ `apply_search_replace(root, path, patchText, backup, expectSha)`
3. **裁决在 Rust 落盘层**：`commands/revision.rs::check` 比 `sha_of_file(target)` 与期望值，
   不一致 → 返回 `STALE_WRITE`，**整笔不落盘**，磁盘保持原样。
   消息里点名 `rel`、期望 sha、当前 sha，并直接要求「重新 read_file 拿最新内容，把改动在新版本上重做」。
4. **向后兼容**：`expect_sha(s) = None` 时完全走旧行为（不校验）。老调用方与既有单测零改动。
   追加模式（`append=true`）不做 CAS——追加不改前文，不会冲掉别人的改动。
5. **连续写同一文件不必重读**：写成功后后端回传新 `sha`（`WrittenFile.sha` / `WriteTextResult.sha`），
   前端 `noteWriteSha` 更新指纹。

## 写入台账（.wte/rev_log.jsonl）

每次成功写入追加一行，`rev` 单调递增 = 该项目的写入版本号：

```json
{"rev":1,"ts":1764…,"tool":"write_text","path":"scripts/stats.mjs","before":"absent","after":"9f…"}
```

超过 2000 行只留最后 500 行（防日志滚大）。查询命令 `project_revision({root})` 返回当前 rev + 最近 5 条。

另提供 `write_snapshot_manifest(root, files, tag)`：按「启动那一刻的 rev」生成
`<root>/.wte/snapshots/<tag>-rev<n>.json`（每文件 sha），供导出/发布留档核对。
（本版只落地函数与台账，尚未接到任何导出流程。）

## 覆盖范围与明确不覆盖

纳入 CAS：智能体可见的写入口 `write_code`（C++ / Python / HTML / 多文件 / diff 应用）、
`write_text_file`、`apply_search_replace`。这三处是模型真正会用的路径。

**不纳入**（刻意）：插件安装、构建产物、`brain.rs` 内部状态文件、`plugins.rs`/`ccache` 等
非用户资产的机械写盘，以及 `restore_code_history`（回滚是用户显式操作，语义就是覆盖）。

## 验证

- `cargo test --lib revision::` → 7 项（不传期望放行 / 一致放行 / 过期拒绝 / 期望 absent 但被建 / 路径别名匹配 / rev 台账递增 / 快照清单）
- `cargo test --lib write_code_rejects_stale_revision` → 端到端：读到 v1、盘上已 v2 → `STALE_WRITE` 且盘上仍是 v2；重读后写入成功并记台账
- `npx vitest run tests/write-guard.spec.ts` → 10 项（含指纹记账 4 项）
- `npx vue-tsc --noEmit` 与 `npm run build` 通过
