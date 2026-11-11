# 4 会话 prompt 补丁（前端优化线收口 · 未改原文件，供主脑应用）

> **状态：未提交、未应用。** 主脑应用前请先确认 HEAD 与 BASE 锚点（见补丁 #2），
> 并核对补丁 #3 与主脑 C2 状态段的合并关系。应用后建议删除本文件或移入 `docs/archive/`。
>
> **补丁 #3 与主脑 C2 状态段为合并关系，不是替换关系**——应用时保留两者：
> - **C2 状态段**（主脑已写入原文件，说明「历史 commit message 与代码不符」）→ 保留；
> - **会话 3 验收 / 会话 4 清单**（本补丁，给出「验收时该等哪个码」）→ 另加，不互相覆盖。
>   否则要么丢「为什么 message 不准」的说明，要么丢「验收等哪个码」的判据。
>
> 原文件 `docs/parallel-4-session-prompts.md` 已由主脑提交到 `08a5a26`（含 app/ 前缀统一 + 错误码拆分口径 §3.5
> + 权限模型待确认），**本文件不修改原文件**，只提供「替换段落」。主脑按定位锚点逐段应用，**勿整文件覆盖**。

---

## 应用前置（主脑执行，勿跳过）

```bash
git log --oneline -3            # 确认 HEAD 与 BASE 锚点
git status --short docs/parallel-4-session-prompts.md   # 确认 M 状态：空=已提交可应用；非空=等主脑提交后再应用
git rev-parse HEAD              # 记下实际 BASE，填入补丁 #2 的 <BASE>
```

## 补丁 1 · 依赖前置落 prompt 头部（4 份 prompt 第一条硬指令）

**会话 1** —— 定位：在 `你负责 TraceTimeline 补丁（会话 1/4，独立 worktree 中）。` 之后插入：
```
开跑第一条硬指令：cd app && npm install（worktree 无 node_modules；未装先装，否则 npx vue-tsc 会因缺依赖误报"代码坏了"）。
```

**会话 2** —— 定位：在 `你负责 CodePreview 补丁（会话 2/4，独立 worktree 中）。` 之后插入：
```
开跑第一条硬指令：cd app && npm install（同上；未装先装，否则 vue-tsc/vite build 误报缺依赖）。
```

**会话 3** —— 定位：在 `你负责 Rust 侧 plugin://trace 事件发射（会话 3/4，独立 worktree 中）。` 之后插入：
```
开跑第一条硬指令：cargo build（worktree 无 target；未装先装，否则 cargo test 无法跑）。
```

**会话 4** —— 定位：在 `你负责验收准备（会话 4/4，非功能任务，独立 worktree 中）。` 之后插入：
```
无需依赖安装（只写 docs/，纯文档任务）。
```

---

## 补丁 2 · BASE 锚点（4 份 prompt 正文）

每份 prompt 在「补丁 1 的开跑第一条」之后插入：
```
基线锚点：你的 worktree 必须从 <BASE> 检出；git rev-parse HEAD 核对，对不上立即停下（勿 pull/切分支漂基线）。
```

> **<BASE> 为占位符，由主脑开跑前用 `git rev-parse HEAD` 填入实际值**（当前实测 HEAD = `08a5a26`）。
> **不要硬编码**——主脑改完提交后 HEAD 前移，硬编码会让 4 个会话集体「立即停下回报」卡住。

---

## 补丁 3 · 错误码口径修正（会话 3 验收 + 会话 4 清单）

**会话 3** —— 定位：在验收段 `payload 字段符合契约。` 之后补充：
```
错误码口径按拆分写（勿照 95d98fc 的 commit message 写"→PLUGIN_RESOURCE_EXCEEDED"）：
- 响应超时 → PLUGIN_RPC_TIMEOUT（增量间隔 >30s / 总时长超限 / 看门狗 30s 硬超时）
- 资源越界 → PLUGIN_RESOURCE_EXCEEDED（子进程内存 >200MB / CPU 失控）
- 压测插件 mode=loop 触发的是 PLUGIN_RPC_TIMEOUT（不是 RESOURCE_EXCEEDED）
```

**会话 4** —— 定位：验收内容段补充：
```
错误码口径（验收判据）：按拆分——PLUGIN_RPC_TIMEOUT（响应超时）/ PLUGIN_RESOURCE_EXCEEDED（资源越界）；
压测 mode=loop → RPC_TIMEOUT。勿以 commit message 为准。
```

---

## 补丁 4 · 权限归属改回「待主脑确认」（前端线不拍板）

**会话 3 prompt 内** —— 替换：
```
旧：权限模型两待办（已确认归本会话）：
    - 网关内建 permissions 执行点（白名单约束 exe 形态）
    - 契约补 permissions.listen
新：权限模型两待办（归属待主脑确认，本会话不自行承接）：
    - 网关内建 permissions 执行点（白名单约束 exe 形态）
    - 契约补 permissions.listen
    - 后端线建议单列（会话3已超载 / 权限跨 exe+DSH 两形态 / 不阻塞主链）；
      若最终塞会话 3，需先砍其部分任务再接收。
```

**文末「权限模型两条待办」段** —— 替换：
```
旧：## 权限模型两条待办（已确认归会话 3）
    - 网关内建 permissions 执行点（白名单约束 exe 形态）
    - 契约补 permissions.listen
    - 已确认：归会话 3（同为 Rust/契约层），会话 3 prompt 已加「权限模型两待办」段，避免再开一个会话踩 src-tauri/。
新：## 权限模型两条待办（归属待主脑确认）
    - 网关内建 permissions 执行点（白名单约束 exe 形态）
    - 契约补 permissions.listen
    - 归属：后端线建议单列（会话3已超载 / 权限跨 exe+DSH 两形态 / 不阻塞主链），待主脑最终确认；
      若塞会话 3 需先砍其部分任务。前端线不拍板。
```

---

## 应用清单（主脑逐段执行）
| # | 补丁 | 位置 | 动作 |
|---|---|---|---|
| 1 | 依赖前置 | 会话1/2/3/4 prompt 头部 | 各插一行硬指令 |
| 2 | BASE 锚点 | 会话1/2/3/4 prompt 正文 | 各插一行基线锚点 |
| 3 | 错误码口径 | 会话3 验收 + 会话4 清单 | 各补一段 |
| 4 | 权限归属 | 会话3 prompt 内 + 文末段 | 替换为"待主脑确认" |
