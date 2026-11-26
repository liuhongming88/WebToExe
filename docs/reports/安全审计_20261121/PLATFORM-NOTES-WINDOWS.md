# 平台适配说明（Windows / 本机）

本 skill 自带的两个校验脚本原本依赖 POSIX 专有打开标志 `O_NOFOLLOW | O_NONBLOCK`。Windows 上 `fs.constants.O_NOFOLLOW` 不存在，脚本会直接以「OS no-follow and nonblocking input protection is unavailable」拒绝一切输入，等于在本平台不可用。

本目录下的脚本已做跨平台适配（只改读文件方式，**校验逻辑、schema 语义、状态机全部未改**）：

- 有 `O_NOFOLLOW` / `O_NONBLOCK` 的平台：仍走原来的 no-follow + nonblock 打开路径，行为与上游一致。
- Windows（缺这两个常量）：改用 `lstat` 判符号链接与常规文件 + `readFileSync`，保留 5 MiB 体积上限与 UTF-8 严格解码。

原始文件已备份为 `validate-findings.cjs.upstream.bak`、`validate-coverage-ledger.cjs.upstream.bak`；若要恢复上游行为，直接覆盖回去即可。

## 使用方式（本机）

```powershell
node <skill-dir>\validate-findings.cjs <output-dir>\findings.json
node <skill-dir>\validate-coverage-ledger.cjs <output-dir>\coverage-ledger.json
```

自检：`node validate-findings.test.cjs`（34 项）/ `node validate-coverage-ledger.test.cjs`（31 项），Windows 上 pass 29 + skip 5、pass 24 + skip 7，fail 均为 0；跳过的用例是需要 POSIX 语义的那部分。

## 已知未适配（如实列出）

1. **证据来源仍限仓库相对路径**：`evidence.file` / `reviewed_paths` 不接受运行期文件（日志、`%APPDATA%` 配置、命令输出）。工程类审计只能把运行期路径写进 `description` 散文，机器不可复核。
2. **`execution` 字段假设攻击者模型**：`attacker_perspective` / `payloads` 对功能性缺陷只能退化为「复现输入」。
3. **`severity.impact` 只有安全锚点**：没有 correctness / delivery / ux 维度，工程缺陷与数据泄露不可比。
4. **隔离 hunter/verifier 未适配**：本平台只有 `create_agent → OrganizerAgent`，没有 skill 所述独立 Task 原语；没有操作系统级沙箱时，`confirmed` 档在纪律上不可产出。

这四条属于 schema 设计层面，不是平台安装层面；若要平台化到「工程审计也能直接用」，需要扩 schema（见 `SCHEMA-FIT-REVIEW.md`）。
