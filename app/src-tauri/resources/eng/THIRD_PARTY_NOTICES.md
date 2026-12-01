# Third-Party Notices — 工程流程技能包（`resources/eng/`）

本目录下的技能由 `eng_skills.rs` 在启动时释放到 `%APPDATA%/WebToExeLhm/skills/eng/`，
随 WebToExeLhm（整体 AGPL-3.0）分发。下列条目是**第三方内容**，按其各自许可证保留归属。
本文件即 Apache-2.0 §4(d) 与 MIT 许可所要求的"随分发保留归属声明"的落实处。

---

## 1. cpp-coding-standards — ⚠️ 许可证与 frontmatter 不一致，需法务复核

| 项 | 值 |
|---|---|
| 技能 | `cpp-coding-standards/SKILL.md` |
| frontmatter 标注 | `license: MIT` / `origin: ECC`（继承自 ECC 打包时的标注） |
| **实际上游** | **C++ Core Guidelines**（isocpp/CppCoreGuidelines） |
| **上游实际许可证** | **Standard C++ Foundation 自定义许可证（非 MIT）** |

**上游许可证关键条款（原文摘录）**：

> Copyright (c) Standard C++ Foundation and its contributors
>
> Standard C++ Foundation grants you a worldwide, nonexclusive, royalty-free,
> perpetual license to copy, use, modify, and create derivative works from this
> project **for your personal or internal business use only**.

**风险说明**：该上游许可证**只授予"个人或内部业务使用"**，**未授予再分发 / 再许可权**，
且明显**不是 MIT**。本技能正文自称 "derived from the C++ Core Guidelines"，属**衍生作品**。
若 WebToExeLhm 对外**商业分发**，把该衍生技能一并分发，可能超出上游授权范围。

- ECC 以 MIT 打包它，**不能**为 ECC 并不持有版权的 C++ Core Guidelines 内容重新授权。
- **处置建议（二选一，落地前请过法务）**：
  1. **剔除**：把 `cpp-coding-standards` 从 eng 包移除，改用平台自撰的 C++ 规范要点（不引用上游正文）；
  2. **改写为不复制表达**：只保留规范编号/条款名等事实性引用（事实与条款编号不受版权保护），
     删除对上游正文的表达性复述，并在本文件注明"仅引用条款名，不含上游表达性内容"。
- 在此事解决前，对外分发应视 `cpp-coding-standards` 为**受限内容**。

上游出处：https://github.com/isocpp/CppCoreGuidelines
上游许可证全文：https://github.com/isocpp/CppCoreGuidelines/blob/master/LICENSE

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

## 3. 其余 9 个技能 — 无第三方出处标记

`code-review` / `codebase-design` / `debugger` / `domain-modeling` / `grilling` /
`improve-codebase-architecture` / `qt-cpp-split-tu` / `security-review` / `tdd`
的 frontmatter **均无 `origin` / `license` 标记**，本包引入时按 fusion-core 内核内
原创中文/英文正文对待。

**注意**：其中 `debugger`、`code-review`、`security-review`、`grilling`、
`codebase-design`、`domain-modeling` 等与 affaan-m/ECC 的同名技能主题高度相似
（ECC 是这些工程纪律技能的知名聚合来源）。**本次审计未逐字比对它们与 ECC 上游的文本重合度**。
若需对商用分发做严格清白性（clean-room）确认，建议补做一次与 ECC 上游的逐技能文本比对，
确认属"独立撰写"而非"复制后再改写"——后者即使改写也可能需保留上游 MIT 归属。

---

## 整体说明

- WebToExeLhm 整体以 **AGPL-3.0** 分发（见仓库根 `LICENSE`）。
- 本目录内的第三方内容（第 1、2 条）按其**各自许可证**分发，WebToExeLhm 的 AGPL-3.0
  **不覆盖、也不改变**这些第三方内容的许可条款。
- 本文件是归属声明集中地；新增第三方技能进 `resources/eng/` 时，**必须**在此补一条对应归属。