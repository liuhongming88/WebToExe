// 报告「数字出处」审计 —— 纯函数，可单测。
//
// 背景（真机 12-12）：平台自分析报告里 298 行写成 305、48 个测试写成 27、92 份文档写成 22。
// 这些数字全部是模型「回忆」出来的，没有任何一条来自本轮工具输出。模型换个更强的也仍会犯，
// 因为「数字必须带出处」从来没被机器检查过。
//
// 本模块做一件事：把结论里「带单位的数字」逐个拿去「有出处的数字集合」里找。
// 有出处的集合来自两部分：
//   1) 结构化计数（stdoutLines / grep 命中数 / list_dir 条数 / rg -c 的行尾计数）—— 权威；
//   2) 证据文本里「数字紧邻计数单位/计数键」的位置 —— 兜底（避免端口号、时间戳、退出码误判）。
// 找不到的记「未验证」，由调用方以页脚形式列出。它不评价结论对错，只暴露「没出处的数字」。
//
// 2026-12-12 代码审查 P1-2 修正：不再做「数字是否在文本里出现」的纯存在性匹配，
// 因为 `port 305`、`exitCode 48` 这类恰好同数字会误判成有出处。

export interface ClaimAudit {
  /** 报告里带单位的数字总数（去重后） */
  total: number;
  /** 在本轮证据中找到出处的数字个数 */
  verified: number;
  /** 未找到出处的数字（原始写法，去重，最多 12 个） */
  unverified: string[];
}

/** 报告里「带单位」的数字：只审计能对应一次真实计数的数字，避开列表序号、版本号、百分比/耗时 */
const CLAIM_RE =
  /(?<![\w.\-/])(\d{2,6})\s*(行|个|份|处|条|次|项|种|张|字|字节|KB|MB|GB|测试|文件|命中|passed|failed|ignored|tests?|files?|lines?|cases?)/gi;

/** 证据里「计数键 + 数字」：只收结构化键（stdoutLines、grep 命中数、list_dir 条数等）。
 *  P2-8：去掉通用单字单位（行|个|份|处|条|次|项|种|测试|文件|命中）作键——那会把
 *  「文件 5」「行 3」这类非计数文本收进 verifiedSet；保留结构化键 + `[^\d]{0,5}` 桥接
 *  （JSON `"stdoutLines":298`、`docCount: 92` 都靠它，且这些键本身足够特异，误报罕见）。 */
const COUNT_KEY_RE =
  /(?:stdoutLines|tests?|files?|counts?|hits|passed|failed|ignored|total|行数|命中数|文件数|测试数|条数)[^\d]{0,5}(\d+)(?![0-9])/gi;

/** 证据里「数字 + 计数单位」：`298 行`、`48 个测试`、`12 files` */
const COUNT_UNIT_RE =
  /(\d{1,6})\s*(?:行|个|份|处|条|次|项|种|测试|文件|命中|passed|failed|ignored|tests?|files?|lines?)/gi;

const MAX_UNVERIFIED = 12;

/**
 * 从证据文本里一次性收集「有出处的数字」集合（O(1) 查询，P2-7）。
 * 只收「紧邻计数键/单位」的数字，不收孤立数字——`port 305`、`exitCode 48` 不进集合。
 */
export function collectVerifiedNumbers(evidence: string): Set<string> {
  const pool = String(evidence ?? "");
  const set = new Set<string>();
  let m: RegExpExecArray | null;
  COUNT_KEY_RE.lastIndex = 0;
  while ((m = COUNT_KEY_RE.exec(pool)) !== null) set.add(m[1]);
  COUNT_UNIT_RE.lastIndex = 0;
  while ((m = COUNT_UNIT_RE.exec(pool)) !== null) set.add(m[1]);
  return set;
}

/** 从一条工具结果的结构化字段收集权威计数（probe_command 的 stdoutLines / rg -c 行尾计数等） */
export function structuredNumbersOf(data: unknown): string[] {
  const out: string[] = [];
  if (!data || typeof data !== "object") return out;
  const d = data as Record<string, unknown>;
  const push = (v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v)) out.push(String(v));
    else if (typeof v === "string" && /^\d+$/.test(v)) out.push(v);
  };
  push(d.stdoutLines);
  if (Array.isArray(d.files)) push(d.files.length);
  if (Array.isArray(d.hits)) push(d.hits.length);
  // rg -c 输出形如 `路径:12`（如 `src/main.cpp:12`、`path:7`）。
  // 判别：行尾 `:数字` 的前缀必须含 ASCII 字母 / 路径分隔符 / 点号（路径特征），
  // 纯数字时钟 `12:30:45`（前缀只有数字与冒号）与任意非路径行尾一律不收（P2-8）。
  if (typeof d.stdout === "string") {
    for (const line of d.stdout.split(/\r?\n/)) {
      const m = /^(.+):(\d+)\s*$/.exec(line.trim());
      if (m && /[A-Za-z]|[\\/]|\./.test(m[1])) push(m[2]);
    }
  }
  return out;
}

/** 兼容单测：判断某个数字是否在证据里作为「计数」出现（前后不接数字，避免 305 命中 3050） */
export function numberMentioned(num: string, evidence: string): boolean {
  if (!num || !evidence) return false;
  return collectVerifiedNumbers(evidence).has(num);
}

/**
 * 审计报告中的带单位数字。
 * @param report   模型输出/报告正文
 * @param evidence 本轮所有成功工具结果拼成的文本（JSON 字符串也可以）
 * @param structuredNumbers 从工具结果结构化字段收集的权威计数（可选，更准）
 */
export function auditReportNumbers(
  report: string,
  evidence: string,
  structuredNumbers: Iterable<string> = [],
): ClaimAudit {
  const text = String(report ?? "");
  const verifiedSet = collectVerifiedNumbers(String(evidence ?? ""));
  for (const n of structuredNumbers) verifiedSet.add(String(n));
  const seen = new Set<string>();
  const unverified: string[] = [];
  let total = 0;
  let verified = 0;
  CLAIM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAIM_RE.exec(text)) !== null) {
    const num = m[1];
    if (seen.has(num)) continue;
    seen.add(num);
    total++;
    if (verifiedSet.has(num)) verified++;
    else if (unverified.length < MAX_UNVERIFIED) unverified.push(num);
  }
  return { total, verified, unverified };
}

/**
 * 生成报告页脚（Markdown）。无可审计数字时返回空串，避免给闲聊式结论加噪音。
 * 未验证不是「结论错误」，而是「这个数字没有本轮证据，采信前请复核」。
 */
export function evidenceFooter(audit: ClaimAudit): string {
  if (!audit.total) return "";
  if (!audit.unverified.length) {
    return `\n\n---\n【证据校验】报告共 ${audit.total} 处带单位数字，全部在本轮证据中找到出处。`;
  }
  return (
    `\n\n---\n【证据校验】报告共 ${audit.total} 处带单位数字，其中 ${audit.verified}/${audit.total} 处在本轮证据中有出处；` +
    `以下数字未找到出处，采信前请用 probe_command / grep 复核：${audit.unverified.join("、")}。`
  );
}

/** 把本轮工具结果压成「可检索的文本」，供审计用（失败结果不算证据） */
export function evidenceTextOf(
  results: ReadonlyArray<{ ok: boolean; data?: unknown }>,
  maxChars = 2_000_000,
): string {
  const parts: string[] = [];
  let used = 0;
  for (const r of results) {
    if (!r.ok) continue;
    let piece = "";
    try {
      piece = typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "");
    } catch {
      piece = "";
    }
    if (!piece) continue;
    parts.push(piece);
    used += piece.length;
    if (used >= maxChars) break;
  }
  return parts.join("\n");
}
