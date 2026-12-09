# 09 · 书籍 / 文档 → Agent Skill（book-to-skill）

> 把一本书、一份 PDF/EPUB/DOCX 或一组资料，转换成**可按需加载的结构化技能**。
> 本章记录原技能的方法论、平台化改造点、使用方式与边界。

## 1. 原技能是什么

上游项目：[virgiliojr94/book-to-skill](https://github.com/virgiliojr94/book-to-skill)（MIT）。
它把一个开放 Agent Skills 标准（`SKILL.md`）的转换流程固化成一个可复用技能。

核心信条：**提炼结构，不做摘要。**

一本书里真正可复用的是：

| 产出 | 含义 |
|---|---|
| 命名框架 | 作者命名的思维模型（如「5 Whys」必须保留原名） |
| 可执行原则 | 什么情况下做什么、不做什么 |
| 分步技术 | 有顺序、可照做的方法 |
| 反模式 | 作者明确反对的做法及原因 |
| 作者精度 | 术语、公式、步骤顺序不翻译、不合并、不「优化」 |

原技能的四种模式：

1. **完整转换**（默认）：给路径 → 跑完整流程；
2. **只分析**：只输出框架/原则清单，不写技能文件；
3. **从已有分析生成**：跳过抽取，直接生成；
4. **更新 / 折叠**：把新资料并入已有技能，只改受影响章节。

原技能的 0–10 步：范围检查 → 校验输入 → 抽取正文 → 预检成本 → 分析结构 →
询问用途 → 命名 → 建目录 → 逐章生成 → 生成索引与主 `SKILL.md` → 自检 → 报告。

原技能的输出结构：

```text
<skill>/
  SKILL.md          触发条件 + 框架速查 + 章节路由
  chapters/         每章一个文件（按需加载）
  glossary.md       术语表（原文 + 一句话解释）
  patterns.md       框架 / 模式清单
  cheatsheet.md     一页纸决策速查
```

## 2. 平台化映射

| 原技能能力 | 平台实现 |
|---|---|
| `/book-to-skill <path>` 命令 | 内置技能 `book_to_skill` + 意图路由（`analyzeIntent` L4） |
| PDF / Office → Markdown | Rust 命令 `book_extract`（`office_kit` + `pdf_kit`，纯库零外部进程） |
| REPL 式按章读取（大书 > 50k token） | `book_extract` 把正文写成 `chapters/chXX-*.txt`，模型 `read_file` 一次读一章 |
| 逐章生成摘要 | 开发者模式知识通道 `devmode.knowledge()`，`expectBuild=false`，不编译 |
| 输出到 `~/.agents/skills/` | 默认 `<项目根>/skills/<slug>/`，用户指定路径优先 |
| `/book-to-skill` 更新 / 折叠 | 内置技能 md 保留「更新 / 折叠」工作流，由模型按旧目录比对 |
| 质量规则 | 内置技能 md 的「质量铁律」10 条 |
| 版权边界 | 内置技能 md 明确：只处理用户有权阅读的文件，不复制整书 |

## 3. 平台新增的代码

| 文件 | 作用 |
|---|---|
| `app/src-tauri/src/skills.rs` | 新增内置技能 `book_to_skill.md`；`BUILTIN_SKILLS` +1；`BUILTIN_SKILL_VERSION` 12 → 13 |
| `app/src-tauri/src/commands/book_extract.rs` | 新增 `book_extract`（抽取 → 章节文件 + 索引）与 `write_text_file`（项目根内写 Markdown） |
| `app/src-tauri/src/lib.rs` | 注册 `book_extract` / `write_text_file`（234 个 IPC） |
| `app/src/api/invoke.ts` | `api.bookExtract(path, outDir?)` 强类型封装 |
| `app/src/stores/toolRegistry.ts` | 新增 `book_extract`（抽取索引）与 `write_text`（写知识文件）工具 |
| `app/src/stores/devmode.ts` | 新增 `knowledge()` 知识通道；选中 `book_to_skill` 时优先于代码闭环 |
| `app/src/stores/requirement.ts` | 新增书籍技能意图正则，路由到 `book_to_skill`（developer 通道） |
| `app/src/stores/agent.ts` | 专业模式检测到知识技能时提示切开发者模式，避免把 Markdown 当源码编译 |

## 4. 使用方式

### 4.1 直接说

```text
把 D:\books\designing-data-intensive-apps.pdf 转成技能
把这份文档整理成知识库
拆书：D:\papers\*.epub
```

意图路由会命中 `book_to_skill`，并提示 / 切换到开发者模式。

### 4.2 手动选择

在技能面板选择「书籍→技能（book_to_skill）」，然后在开发者终端发送需求。

### 4.3 执行过程

1. 平台先调 `book_extract(path, <项目根>/skills/_sources/<slug>)` 抽取正文；
2. 章节索引（标题、相对路径、字符数）直接写进本轮任务说明，不占用模型工具轮；
3. 模型一次 `read_file` 一章 → 生成该章摘要 → `write_text` 落盘；
4. 生成 `glossary.md` / `patterns.md` / `cheatsheet.md` / `SKILL.md`；
5. `finish` 报告目录、章节数、总字数。

整个过程**不调用 compile、不打包 exe**。

## 5. 支持格式与限制

| 格式 | 支持 | 说明 |
|---|---|---|
| `.txt` `.md` `.markdown` `.rst` `.adoc` | ✅ | 直接读取（UTF-8；非 UTF-8 会提示乱码） |
| `.html` `.htm` | ✅ | 去脚本/样式，保留标题与段落 |
| `.epub` | ✅ | `zip` 解包 xhtml，按文件名顺序拼接 |
| `.docx` | ✅ | 解包 `word/document.xml`，按段落切行 |
| `.xlsx` | ✅ | `office_kit` 原生解析（zip+XML，支持 sharedStrings/稀疏单元格） |
| `.pptx` | ✅ | `office_kit` 原生解析（按页取段落，段内 run 拼接） |
| `.pdf` | ✅ | 纯 Rust `pdf_kit`（lopdf）原生抽取，不依赖 poppler |
| 扫描版 PDF / 纯图片文档 | ❌ | 无文本层，需要先 OCR；平台如实报错，不编造内容 |

其他限制：

- 单本正文上限 32MB，超出截断并在 `notes` 标注；
- 单章上限 6 万字符，超出自动再切块；
- 章节数量上限 400，超出并到最后一章；
- 输出目录默认书旁 `.bookskill/<书名>/`，也可显式传 `outDir`。

## 6. 质量与边界

- **不写代码**：知识通道只产出 Markdown，不进入 C++/Python/HTML 构建流水线；
- **不复制整书**：产出是原创提炼，提示词明确禁止整段复制与再分发；
- **不编造**：书中没有的案例、数据、引文不写；
- **按需加载**：主 `SKILL.md` 只放路由与速查，避免一次灌入整本书。

## 7. 测试

| 层 | 用例 |
|---|---|
| Rust | `strip_html` 保结构去脚本；Markdown 标题切章；无标题退化分块；文件名 slug 安全 |
| 前端 | `book_extract` 注册 / on-demand / 低风险 / 参数校验；意图矩阵新增「把这本书转成技能」「把这份 PDF 变成 Agent Skill」 |

实测：Rust `cargo test --lib book_extract` **4 passed**；前端全量 **1304 passed / 112 files**。
