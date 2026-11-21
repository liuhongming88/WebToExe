# 用 V8.4 工程审计检验「三档 schema + 覆盖账本」是否合用

被测对象：上一轮 `V8.4-组合拳实测与功能落地审计_20261121.md` 的结论，改写成 `findings-v84.json`（8 条：5 confirmed / 1 needs_validation / 2 rejected），并用 `validate-findings.cjs` 实跑校验，结果 `PASS: 8 findings valid`。

## 结论先说

**三档结构本身合用**，把「没跑通」和「已证伪」隔离出去这件事，V8.4 报告确实做不到；但这个 schema 是为**安全审计**设计的，用在工程审计上有三处硬伤，其中一处只能靠改 schema 解决。

## 一、结构上成立的部分

1. **三档语义把「证据强度」写进了机器可校验的字段**：V8.4 原文里「⚠️ 半」「需复核」这类模糊态被强制分流——能观测到结果的进 confirmed（如 `v84-intent-board-misjudge`、`v84-vault-not-locked`、`v84-scavenge-npx-unrunnable`、`v84-skillmount-topic-budget`、`v84-l6-panel-typeerror`），只有一次实机观察的进 needs_validation（`v84-dual-instance-exit`），被推翻的断言进 rejected（`reject-v84-paid-401-fallback`、`reject-v84-auto-resume`）。
2. **`rejected` 档价值最高**：`reject-v84-paid-401-fallback` 说明「代码能力正确但默认路径走不到」，`reject-v84-auto-resume` 说明「看起来自动恢复其实是模型自觉继续」——这两条在原文里只是段落结论，改写成 rejected 后有了 `claimed_root_cause` 与 `reason`，可被后续 run 直接复用而不用重查。
3. **`confirmed` 不给 `needs_validation` 标严重度这条纪律**，直接挡住了把「双实例退出」写成高危的冲动。
4. **`fingerprint` 跨验证状态不变 + 全局字典序**，让叠加运行可判定：同一 fingerprint 在下一轮改源码后必须开新验证单元，这一点账本侧也有对应状态（`prior_confirmed_changed_source`）。

## 二、三处硬伤（实测撞到的）

**① `evidence.file` 只接受仓库相对路径，运行期证据无处安放**

V8.4 的核心证据大量在仓库之外：`%APPDATA%\WebToExeLhm\logs\webtoexe-20261121.log` 的注入字数、`upstreams.json` 的私有源条数、`npm install` 的 stderr、实机进程退出观察。校验器直接拒收绝对路径与带盘符路径，我只能把运行期文件路径塞进 `description` 文本、把 `file` 换成产生该状态的源码文件。结果是**证据被降级成散文**，机器无法复核，`trace` 也受同一限制。

**② `execution.attacker_perspective` / `payloads` 假设了攻击者模型**

工程 bug 没有攻击者。写 confirmed 时这三个字段只能填「非攻击视角：以普通用户操作路径复现」，`payloads` 退化成复现输入。字段语义被掏空，却又是必填。

**③ `severity` 的 impact 锚点是安全损害，不是交付损害**

`v84-intent-board-misjudge` 的真实影响是「整条编译链走错语言栈、场景三验收失败」，这在该 schema 里只能表达成 impact=high 的泛化说法；没有「correctness / delivery / UX / maintainability」这类维度，就无法区分「用户拿不到正确产物」和「数据被读走」。

另外两个小摩擦：`conditions.kind` 的 9 类枚举里没有「代码规则与文案不一致」这种纯产品口径冲突，只能硬塞 `user_interaction` / `data_state`；`remediation.code_changes.fixed_code` 对「改一个正则常量」很自然，对「改状态机接线」则塞不下。

## 三、覆盖账本的合用度

- **合用**：`coverage_id` 由 canonical refs 百分号编码拼接、状态机硬表（planned/covered/candidate/blocked…）、`reviewed_paths` 与 `local_checks` 的归属校验，确实能防「声称覆盖了其实没读」。本次 7 个单元一次过校验（`PASS: 7 coverage units valid`）。
- **不合用**：`reviewed_paths` 同样是仓库相对路径，运行期证据（日志、配置、测试输出）无法作为 reviewed path 记账；`local_checks` 的 `artifact` 必须是 `agents/<id>/artifacts/` 下由 parent 提升的文件，而「跑了一次 vitest / cargo test」这类检查在本环境没有可信提升通道，只能全部降级为 `method: source`。**结果是账本能证明「我读过哪些源码」，不能证明「我跑过哪些验证」。**

## 四、要改的三处（不改则工程审计永远只能写散文）

1. `evidence` 增加 `source_kind`：`repository | runtime_file | command_output | artifact`，并允许带绝对路径的 runtime 证据（仍禁止读取目标机敏感文件）。
2. `execution` 拆两条轴线：安全路径保留 `attacker_perspective/payloads`，工程路径允许 `reproduction`（步骤 + 期望 + 实测）。
3. `severity.impact` 增加维度枚举 `security | correctness | delivery | ux | maintainability`，否则 impact 分数没有可比性。

## 五、诚实交代

- 本轮 `confirmed` 为空，不是没找到候选，而是**没有操作系统级沙箱就不得执行目标代码**，加上本环境只有 `create_agent → OrganizerAgent`、没有 skill 要求的独立 hunter/verifier 原语，`confirmed` 档在纪律上不可产出。所有源码级候选都停在 `needs_validation`。
- V8.4 那 5 条 confirmed 之所以能成立，是因为**上一轮真的跑了**：vitest 实跑、`analyzeIntent` 实调、`npm install` 实装、日志实读。这反证了 schema 对「有执行证据」的审计是好用的，对「只读源码」的审计是不合用的。
