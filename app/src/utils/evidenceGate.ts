// 报告「数字出处」审计 —— 纯函数，可单测。
//
// 背景（真机 12-12）：平台自分析报告里 298 行写成 305、48 个测试写成 27、92 份文档写成 22。
// 这些数字全部是模型「回忆」出来的，没有任何一条来自本轮工具输出。模型换个更强的也仍会犯，
// 因为「数字必须带出处」从来没被机器检查过。
//
// 本模块做一件很窄的事：把结论里「带单位的数字」逐个拿去本轮工具输出里找；
// 找到记为已验证，找不到列进「未验证」，由调用方以页脚形式附在报告末尾。
// 它不评价结论对错，只把「没出处的数字」暴露给用户。

export interface ClaimAudit {
  /** 报告里带单位的数字总数（去重后） */
  total: number;
  /** 在本轮工具输出中找到出处的数字个数 */
  verified: number;
  /** 未找到出处的数字（原始写法，去重，最多 12 个） */
  unverified: string[];
}

/** 数字 + 计量单位：只审计「能对应一次真实计数」的数字，避开列表序号、版本号 */
const CLAIM_RE =
  /(?<![\w.\-/])(\d{2,6})\s*(行|个|份|处|条|次|项|种|张|字|字节|KB|MB|GB|ms|秒|%|passed|failed|passing|tests?|files?|lines?|cases?)/gi;

const MAX_UNVERIFIED = 12;

/** 判断某个数字是否在证据文本里出现过（前后不能再接数字，避免 305 命中 3050） */
export function numberMentioned(num: string, evidence: string): boolean {
  if (!num || !evidence) return false;
  const re = new RegExp(`(?:^|[^0-9])${num}(?![0-9])`);
  return re.test(evidence);
}

/**
 * 审计报告中的带单位数字。
 * @param report   模型输出/报告正文
 * @param evidence 本轮所有成功工具结果拼成的文本（JSON 字符串也可以）
 */
export function auditReportNumbers(report: string, evidence: string): ClaimAudit {
  const text = String(report ?? "");
  const pool = String(evidence ?? "");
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
    if (numberMentioned(num, pool)) verified++;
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
    return `\n\n---\n【证据校验】报告共 ${audit.total} 处带单位数字，全部在本轮工具输出中找到出处。`;
  }
  return (
    `\n\n---\n【证据校验】报告共 ${audit.total} 处带单位数字，其中 ${audit.verified}/${audit.total} 处在本轮工具输出中有出处；` +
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
