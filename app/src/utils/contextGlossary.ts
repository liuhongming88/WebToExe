// 批次 3 · 术语表（CONTEXT.md）+ ADR 决策记录的统一解析与注入。
//
// 纯函数、零 token（读取/解析不烧模型）、可单测。
//   - parseGlossary：把 CONTEXT.md 的表格行解析成术语对象；
//   - pickGlossaryLines：按需求文本相关度筛术语，生成 ≤800 字摘要，供任意 Agent prompt 注入；
//   - adrFileName / adrFrontMatter：ADR 文件命名与头部模板（只记不可逆决策）。
//
// 术语表格式（每条一行）：
//   术语 | 定义 | 别名/禁用叫法 | 代码落点
// `#` 开头 = 注释，空行忽略。

export interface GlossaryTerm {
  term: string;
  definition: string;
  /** 别名或禁用叫法，逗号分隔 */
  aliases: string[];
  /** 代码落点（文件:行 或模块名） */
  location: string;
}

/** 解析 CONTEXT.md 术语表文本。非法行跳过，不抛异常。 */
export function parseGlossary(md: string): GlossaryTerm[] {
  const out: GlossaryTerm[] = [];
  for (const raw of String(md ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("|").map((c) => c.trim());
    // 容忍表格首尾的竖线（| 术语 | 定义 | ... |）
    const cells = cols.length >= 3 && cols[0] === "" ? cols.slice(1) : cols;
    if (cells.length < 2) continue;
    const term = cells[0];
    const definition = cells[1];
    if (!term || !definition) continue;
    out.push({
      term,
      definition,
      aliases: (cells[2] ?? "")
        .split(/[,，、]/)
        .map((a) => a.trim())
        .filter(Boolean),
      location: cells[3] ?? "",
    });
  }
  return out;
}

/** 需求文本是否命中某个术语（术语名或任一别名出现即命中）。 */
function termHits(term: GlossaryTerm, text: string): boolean {
  const t = text.toLowerCase();
  if (t.includes(term.term.toLowerCase())) return true;
  return term.aliases.some((a) => t.includes(a.toLowerCase()));
}

/** 按相关度筛术语：先取命中的，命中不足 min 时按顺序补足（术语表前置 = 更通用）。 */
export function pickGlossaryTerms(terms: GlossaryTerm[], text: string, min = 3): GlossaryTerm[] {
  const hits = terms.filter((t) => termHits(t, text));
  if (hits.length >= min) return hits;
  const rest = terms.filter((t) => !termHits(t, text));
  return [...hits, ...rest].slice(0, min);
}

/** 术语摘要 → 注入 prompt 的文本块（≤800 字，超出截断）。 */
export function glossaryToBlock(terms: GlossaryTerm[], maxChars = 800): string {
  if (!terms.length) return "";
  const body = terms
    .map(
      (t) =>
        `- ${t.term}：${t.definition}${t.aliases.length ? `（别名：${t.aliases.join("、")}）` : ""}${
          t.location ? `｜落点：${t.location}` : ""
        }`,
    )
    .join("\n");
  return `【术语表 · 本任务相关，统一叫法】\n${body}`.slice(0, maxChars);
}

/** ADR 文件名：NNN-<slug>.md（slug 只留小写字母数字与连字符）。 */
export function adrFileName(seq: number, slug: string): string {
  const s = String(slug ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "decision";
  return `${String(seq).padStart(3, "0")}-${s}.md`;
}

/** ADR 头部模板（只记不可逆决策：背景 / 决策 / 后果 / 替代方案）。 */
export function adrFrontMatter(title: string, decision: string, consequence: string): string {
  return [
    `# ADR · ${title}`,
    "",
    "## 背景",
    "",
    "## 决策",
    decision,
    "",
    "## 后果（不可逆 / 难回滚部分）",
    consequence,
    "",
    "## 替代方案",
    "- 未采用",
    "",
    "## 状态",
    "已接受",
  ].join("\n");
}

// 内置术语表：与仓库根 CONTEXT.md 保持同步（运行时前端无法稳定读仓库磁盘文件，故内联一份）。
// 格式同 parseGlossary：术语 | 定义 | 别名 | 代码落点。
const DEFAULT_GLOSSARY_MD = [
  "接单台 | 多目标意图入口：把用户原话切分为可独立派发的意图任务 | intake、接单、意图切分 | stores/requirement.ts",
  "派单 | 把接单台产出的任务按岗位分派给办公室经理 | dispatch、分派 | stores/devmode.ts",
  "办公室经理 | 多智能体编排总协调者，按岗分派、汇总交棒 | 经理、orchestrator | stores/orchestrator.ts",
  "复现闸门 | 失败修复前硬判定：runtime/behavior 失败且复现信息不全时先落卡停下，编译错误放行 | 复现卡、repro gate | stores/reproGatePure.ts",
  "澄清闸门 | 置信度不足或关键槽位缺失时弹窗先问，不瞎猜 | Grill-Me、澄清卡 | stores/requirement.ts",
  "需求账本 | 澄清结果落盘（.wte/intent-ledger.json），区分用户确认与平台假设 | IntentLedger、账本 | utils/intentLedger.ts",
  "意图契约 | 澄清后锁定的验收口径，执行与验收读同一份 | contract、契约 | utils/intentContract.ts",
  "交棒 | 任务完成时的结构化摘要（目标/证据/产物/下游输入），供下一环节接手 | handoff、交接 | stores/devmode.ts",
  "副脑 | 平台内嵌本地模型（免费池），做意图理解与规则兜底 | brain、免费池 | stores/requirement.ts",
  "免费池 | 本地 DSH 网关（127.0.0.1:8787）的免费模型通道 | dsh、免费额度 | src-tauri gateway",
  "开发者模式 | 高级用户模式，暴露完整工具与中间栏，可自主编排 | dev 模式 | stores/devmode.ts",
  "儿童模式 | 面向低龄用户的简化模式，内容与交互收敛 | 儿童板块 | stores/kidmode.ts",
  "ADR | 不可逆决策记录（.wte/adr/NNN-slug.md） | 决策记录 | .wte/adr",
  "技能权限位 | 技能触发方式：manual（仅人工点名）/auto（模型可自触发）/both | invocation | src-tauri skills.rs",
  "复现卡 | 复现闸门落盘四要素：命令/输入/期望/实际（+环境） | repro card | .wte/repro/<hash>.md",
].join("\n");

/** 按需求文本生成术语表注入块（≤800 字，纯函数、零 token、不依赖磁盘）。 */
export function contextGlossaryBlock(requirement: string, maxChars = 800): string {
  const terms = parseGlossary(DEFAULT_GLOSSARY_MD);
  const picked = pickGlossaryTerms(terms, String(requirement ?? ""), 3);
  return glossaryToBlock(picked, maxChars);
}
