# Third-Party Notices — 工程流程技能包（`resources/eng/`）

本目录下的技能由 `eng_skills.rs` 在启动时释放到 `%APPDATA%/WebToExeLhm/skills/eng/`，
随 WebToExeLhm（整体 AGPL-3.0）分发。下列条目是**第三方内容**，按其各自许可证保留归属。
本文件即 Apache-2.0 §4(d) 与 MIT 许可所要求的"随分发保留归属声明"的落实处。

---

## 1. cpp-coding-standards — ✅ 已 clean-room 重写，现为平台原创（v2.0.0）

| 项 | 值 |
|---|---|
| 技能 | `cpp-coding-standards/SKILL.md` |
| 现状 | **平台原创**，`version: "2.0.0"`，无第三方出处标记 |

**处置记录**：旧版（v1）自称 "derived from the C++ Core Guidelines"，并复制了上游的
规则编号表（P.8 / R.1 / F.16… 及其摘要），属**表达性内容的衍生作品**。而 C++ Core
Guidelines 的上游许可证为 **Standard C++ Foundation 自定义许可证**，只授权
"个人或内部业务使用"，**未授予再分发 / 再许可权**，且**不是 MIT**——因此旧版随
WebToExeLhm 对外分发存在许可证风险（ECC 以 MIT 打包它不能为 ECC 不持有版权的内容重新授权）。

**已采取的整改**：v2.0.0 **clean-room 重写**，仅基于通用 C++ 工程常识（RAII / 智能指针 /
Rule of Zero·Five / 强类型 / 值语义等，均为行业标准概念，不受版权保护），**删除了对上游
规则编号表与摘要文本的复制**，仅保留一条指向 C++ Core Guidelines 的**延伸阅读链接**
（以名称/URL 引用作品不属于复制表达）。已移除 `origin: ECC` / `license: MIT` 标记。

上游原始出处（仅供溯源，现已不复制其内容）：
https://github.com/isocpp/CppCoreGuidelines
https://github.com/isocpp/CppCoreGuidelines/blob/master/LICENSE

> 注：ECC 上游的 `cpp-coding-standards` 与本 v2.0.0 正文已无继承关系，不计入 ECC 归属。

---

## 2. verification-loop — MIT

| 项 | 值 |
|---|---|
| 技能 | `verification-loop/SKILL.md` |
| frontmatter | `license: MIT` / `origin: ECC` |
| 上游项目 | affaan-m/ECC（ECC Tools） |
| 版权 | `Copyright (c) 2026 Affaan Mustafa` |

上游 MIT 许可证全文（要求在任何副本中保留以下版权与许可声明）：

```
MIT License

Copyright (c) 2026 Affaan Mustafa

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

上游出处：https://github.com/affaan-m/ECC

---

## 3. 其余 9 个技能 — ✅ 已完成 clean-room 比对，独立原创

`code-review` / `codebase-design` / `debugger` / `domain-modeling` / `grilling` /
`improve-codebase-architecture` / `qt-cpp-split-tu` / `security-review` / `tdd`
的 frontmatter **均无 `origin` / `license` 标记**。

**已完成的清白性核查（逐技能与 affaan-m/ECC 上游正文比对，取证走 GitHub Contents API）**：

- 这 9 个里，**只有 `security-review` 在 ECC 有同名技能**，其余 8 个在 ECC 全仓
  （138 个技能全枚举）**没有对应技能**，无从构成抄袭。
- 唯一同名的 `security-review`：ECC 上游是 "checklist + secrets management" 定位、
  TypeScript/zod 示例；本平台版是 diff 审计方法论（"只报可证实可利用且由本次变更引入
  的风险"、右侧行号约定、`[L_start, L_end]`、置信度下限）。**两套独立文档，无表达层面
  承继**，判定为独立撰写。
- `code-review`：ECC 仅有 `pi/core/commands/code-review.md`（slash 命令，非 SKILL），
  且其正文署名 "adapted from PRPs-agentic-eng by Wirasm"，与本平台版（Mermaid +
  新版行号约定）来源、结构均不同。
- `tdd`：ECC 只有框架专属的 `tdd-workflow` / `django-tdd` 等（含 ECC 专属脚本），
  与本平台版（seams / tracer bullet 概念文）零重合。

**结论**：这 9 个技能**全部清白，无需补 ECC / Affaan Mustafa 的 MIT 归属**。
其中 `security-review` 与 ECC 同名但内容无关，特此记录以免日后被误判为抄袭。

---

## 整体说明

- WebToExeLhm 整体以 **AGPL-3.0** 分发（见仓库根 `LICENSE`）。
- 本目录内的第三方内容（第 1、2 条）按其**各自许可证**分发，WebToExeLhm 的 AGPL-3.0
  **不覆盖、也不改变**这些第三方内容的许可条款。
- 本文件是归属声明集中地；新增第三方技能进 `resources/eng/` 时，**必须**在此补一条对应归属。