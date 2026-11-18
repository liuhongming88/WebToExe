// 技能/提示词文本编辑准则（融入 mattpocock/skills 的 writing-for-agents 元技能）。
//
// 用在哪：FixMemory 自进化改写技能、apply_self_patch 改提示词、组合技能自动组装描述时，
// 对「写出来的文本」做一次轻量 lint——这些路径以前只校验结构（补丁能否命中、步骤是否非空），
// 从不校验文本质量，导致自进化可能把规则写成「不要做 X」这种会污染模型上下文的反例。
//
// 五条准则（摘自 writing-for-agents）：
//   1. 正向表述优先：否定句（"不要/禁止/Don't/Never"）会把被禁的词拉进模型上下文；
//      关键铁律可保留否定，但纯禁令应改写成「应当做什么」。
//   2. leading word：用模型已理解的概念名（tracer bullet / red-green / fog-of-war）当锚点，
//      而不是自造生僻词组。
//   3. no-op 剪枝：删掉不改变行为的套话（"请注意""下面很重要""简而言之"）。
//   4. single source of truth：环境/代码是真相，文档只写一次；重复陈述同一规则是 cache。
//   5. context pointer 措辞：指向别处的句子，措辞要明确触发条件（"当 X 时读取 Y"），
//      而非含糊的"详见相关文档"。
//
// 思想②（借自 NVIDIA Auto Ontology 的 answer+SQL+rows 与 "empty answer is a bug, not an answer"）：
//   6. provenance：输出答案/结论/数字时要求附出处（SQL 查询 + 底层数据行/引用），
//      无出处的数字不可审计；
//   7. empty-as-bug：空结果视为失败/bug（换条件重试），不得当作合法答案返回。
// 这两条只对「承诺输出事实性结论」的技能文本生效，纯代码/界面技能不受影响。
//
// 纯函数、零依赖，返回可机读的问题列表；不自动改文本（改不改由调用方决定）。

export interface LintIssue {
  rule:
    | "positive"
    | "leading-word"
    | "no-op"
    | "single-source"
    | "context-pointer"
    | "provenance"
    | "empty-as-bug";
  severity: "warn" | "info";
  /** 命中的原文片段（截断） */
  excerpt: string;
  hint: string;
}

/** 纯噪声套话：出现即为 no-op（不影响模型行为的填充词） */
const NOOP_PHRASES = [
  "请注意，", "请注意:", "需要注意的是", "简而言之", "总而言之",
  "众所周知", "显而易见", "下面很重要", "重要的是要记住",
  "please note that", "it is important to note", "in conclusion",
];

/** 含糊的指针措辞：没有明确触发条件 */
const VAGUE_POINTERS = ["详见相关文档", "参见上文", "见前文", "see above", "see related docs"];

/**
 * 对技能/prompt 文本做 lint，返回问题列表（空数组 = 干净）。
 * @param text 待检查文本
 * @param opts.strictPositive 是否严格检查否定句（默认 true；铁律场景可关）
 */
export function lintSkillsText(
  text: string,
  opts: { strictPositive?: boolean } = {},
): LintIssue[] {
  const issues: LintIssue[] = [];
  if (!text || !text.trim()) return issues;
  const lines = text.split("\n");

  // 规则 3：no-op 套话
  for (const phrase of NOOP_PHRASES) {
    const idx = text.toLowerCase().indexOf(phrase.toLowerCase());
    if (idx >= 0) {
      issues.push({
        rule: "no-op",
        severity: "info",
        excerpt: text.slice(idx, idx + Math.min(phrase.length + 12, 40)),
        hint: `删掉填充语「${phrase}」，它不改变模型行为`,
      });
    }
  }

  // 规则 5：含糊指针
  for (const phrase of VAGUE_POINTERS) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) {
      issues.push({
        rule: "context-pointer",
        severity: "warn",
        excerpt: phrase,
        hint: "把指针改成明确的触发条件式：当 X 时读取 <具体路径/名称>",
      });
    }
  }

  // 规则 1：否定句密度。铁律允许否定，但连续/高密度否定 = 反例清单，应正向化。
  if (opts.strictPositive !== false) {
    const negLines = lines.filter((l) =>
      /(不要|禁止|别|切勿|严禁|never|do\s*not|don't|must\s*not|avoid)/i.test(l),
    );
    if (negLines.length >= 3 && negLines.length / Math.max(lines.length, 1) > 0.25) {
      issues.push({
        rule: "positive",
        severity: "warn",
        excerpt: negLines[0].trim().slice(0, 40),
        hint: `否定句偏多（${negLines.length} 行）：把纯禁令改写成「应当做什么」，保留少量关键铁律`,
      });
    }
  }

  // 规则 4：同一子句在文中重复出现 ≥2 次（single source of truth）。
  // 按句号/分号/换行切成子句，去掉行首标签前缀（"开头说明：xxx" 与 "xxx" 视为同一句）。
  const seen = new Map<string, number>();
  for (const raw of lines) {
    const clauses = raw.split(/[。；;]/);
    for (const clause of clauses) {
      const c = clause
        .trim()
        .replace(/^[#*>\-\s]*[^\n：:]{0,8}[：:]\s*/, "") // 去 "开头说明：" 之类短前缀
        .replace(/^[#*>\-\s]+/, "")
        .trim();
      if (c.length < 10) continue;
      seen.set(c, (seen.get(c) ?? 0) + 1);
    }
  }
  for (const [clause, count] of seen) {
    if (count >= 2) {
      issues.push({
        rule: "single-source",
        severity: "info",
        excerpt: clause.slice(0, 40),
        hint: "同一规则重复陈述：保留一处，其余改成指针（环境/代码是唯一真相）",
      });
      break; // 同类只报一次，避免刷屏
    }
  }

  // 思想② · 规则 6：答案/结论/数字/统计 类输出，却全文没有任何「出处」要求 → 提醒补 provenance。
  // 触发面刻意收窄到「事实性结论」措辞，避免纯代码/界面技能被误报。
  if (/答案|结论|数字|统计|报表|指标|营收|数据结果|查询结果|输出报告/.test(text)) {
    const hasProvenance = /出处|来源|引用|证据|sql|查询语句|数据行|底层行|行号|依据|根据.*(数据|表|文件)|ref\b/i.test(text);
    if (!hasProvenance) {
      const hit = lines.find((l) => /答案|结论|数字|统计|报表|指标|营收|查询结果/.test(l)) ?? text;
      issues.push({
        rule: "provenance",
        severity: "warn",
        excerpt: hit.trim().slice(0, 40),
        hint: "输出事实性结论时要求附出处（查询/SQL + 底层数据行/引用），无出处的数字不可审计",
      });
    }
  }

  // 思想② · 规则 7：把「空结果/没找到」当合法答案的措辞 → 提醒改成 bug 语义（换条件重试/报错）。
  const emptyAsAnswer =
    /(空结果|没找到|查不到|无数据|返回\s*null|输出\s*空)\s*(就|即|则)?\s*(作为|当作|直接)?\s*(答案|返回|输出|结束|正常)/i.test(text) ||
    /(如果|若|当).{0,12}(空结果|没找到|查不到|无数据).{0,12}(答案|返回|输出|即可|正常)/i.test(text);
  if (emptyAsAnswer) {
    const hit = lines.find((l) => /空结果|没找到|查不到|无数据|null|输出\s*空/i.test(l)) ?? text;
    issues.push({
      rule: "empty-as-bug",
      severity: "warn",
      excerpt: hit.trim().slice(0, 40),
      hint: "空结果应视为 bug（换条件/换工具重试后仍空则报错），不要当作合法答案返回",
    });
  }

  return issues;
}

/** lint 摘要（给日志/UI 用） */
export function lintSummary(issues: LintIssue[]): string {
  if (!issues.length) return "文本准则检查通过";
  const warns = issues.filter((i) => i.severity === "warn").length;
  return `文本准则检查：${issues.length} 条建议${warns ? `（${warns} 条需注意）` : ""}`;
}

/**
 * 注入到 selfReflect 总结提示词 / 组合技能描述提示词的准则块。
 * 让模型「写的时候」就遵守，lint 只是事后兜底。
 */
export const WRITING_FOR_AGENTS_INJECTION = [
  "【文本写作准则 · 自进化必须遵守】",
  "1. 用正向句写规则（应当做什么）；纯禁令会被写进模型上下文产生反效果，关键铁律除外。",
  "2. 复用模型已懂的概念名（如 red-green-refactor、tracer bullet、frontier）当锚点，少造生僻词。",
  "3. 删除不改变行为的套话（请注意/简而言之/重要的是）。",
  "4. 同一规则只写一次；环境与代码是唯一真相，其余用「当 X 时读取 Y」的指针。",
  "5. 输出答案/结论/数字时附带出处（查询/SQL + 底层数据行或引用），无出处的数字不可审计。",
  "6. 空结果视为 bug：换条件或换工具重试，仍为空则明确报错，不要当作合法答案返回。",
].join("\n");
