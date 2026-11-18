// 独立校验员（V8.3）：治「AI 瞎写代码」的核心一刀——作者不是裁判。
//
// 病根：平台原来的验收是出代码的那个脑自己判「本轮通过/不通过」。
//   自己写、自己判，占位符、假数据、没编译都能自评过关，用户看到的是「说成功了但跑不起来」。
//
// 做法（对齐 CodeHero / Meta-Harness 那套「builder ≠ checker」）：
//   ① 先跑机械验收（$0、确定性）：文件不存在 / 空文件 / 有 TODO / 空函数体 / 没编译 → 直接判死；
//   ② 只有机械全通过，才交给「独立校验员」做语义判定（另一个调用、另一个 system，只判不改）；
//   ③ LLM 不可用 → 返回 UNKNOWN，绝不冒充 PASS；
//   ④ 连续两次 FAIL → 熔断，交给诚实失败收敛，不允许无限「再试一次」。
import {
  mechanicalCheck,
  contractBrief,
  type ArtifactSnapshot,
  type IntentContract,
  type MechanicalResult,
} from "./intentContract";

export type Verdict = "PASS" | "FAIL" | "UNKNOWN";

export interface VerifyResult {
  verdict: Verdict;
  /** 机械检查结果（永远有，便于排查是不是被机械项判死） */
  mechanical: MechanicalResult;
  /** 语义层判定出的缺失项（机械项已覆盖的不重复列） */
  missing: string[];
  /** 判定理由（写进日志，便于用户核对，不许写「我觉得」） */
  reasons: string[];
  /** 是否真的调用了 LLM（false = 只做了机械判定） */
  usedLlm: boolean;
}

export type VerifierLlm = (
  messages: Array<{ role: string; content: string }>,
) => Promise<{ ok: boolean; content: string }>;

/** 连续 FAIL 熔断阈值：撞到即停，改走诚实失败，不再「再试一次」 */
export const VERIFY_FAIL_LIMIT = 2;

/** 独立校验员的系统提示：只判不改，且明确禁止「作者说完成就放行」 */
export const VERIFIER_SYSTEM = [
  "你是独立验收员，不是本次任务的作者。",
  "你的唯一职责：对照「意图契约」判断交付物是否真的做到了，输出 JSON。",
  "硬约束：",
  "1) 不许修改、补写任何代码；不许提出具体改法代替判定（只允许指出缺失项）。",
  "2) 不许因为作者声称「已完成 / 已通过 / 已测试」就放行——只认证据。",
  "3) 证据不足的项判 missing，并在 reasons 里写明缺什么证据，不许脑补。",
  "4) 占位符、空实现、假数据、未编译却声称成功，一律 FAIL。",
  '只输出 JSON：{"verdict":"PASS"|"FAIL","missing":["..."],"reasons":["..."]}，不要任何解释文字。',
].join("\n");

/** 产物摘要：给校验员看要点，不喂全文（省 token 且防被代码淹没） */
export function artifactBrief(snap: ArtifactSnapshot, maxPerFile = 600): string {
  const files = snap.files ?? [];
  const lines: string[] = [
    `产物文件 ${files.length} 个：`,
    ...files.map((f) => `- ${f.path}（${f.size} 字节）`),
    `编译：${snap.compiled === undefined ? "未执行" : snap.compiled ? "成功" : "失败"}`,
    `运行：${snap.runOk === undefined ? "未执行" : snap.runOk ? "成功" : "失败"}`,
  ];
  if (snap.lastError) lines.push(`末次错误：${snap.lastError.slice(0, 300)}`);
  for (const f of files) {
    if (typeof f.content !== "string" || !f.content) continue;
    const head = f.content.slice(0, maxPerFile);
    lines.push(`\n—— ${f.path} 前 ${Math.min(maxPerFile, f.content.length)} 字 ——\n${head}`);
  }
  return lines.join("\n");
}

/** 解析校验员 JSON（容忍围栏与前后缀；解析失败 → UNKNOWN，绝不默认 PASS） */
export function parseVerdict(raw: string): { verdict: Verdict; missing: string[]; reasons: string[] } | null {
  const text = (raw || "").trim();
  if (!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]) as {
      verdict?: string;
      missing?: unknown;
      reasons?: unknown;
    };
    const v = String(obj.verdict ?? "").toUpperCase();
    const verdict: Verdict = v === "PASS" ? "PASS" : v === "FAIL" ? "FAIL" : "UNKNOWN";
    const missing = Array.isArray(obj.missing) ? obj.missing.map((x) => String(x)).slice(0, 12) : [];
    const reasons = Array.isArray(obj.reasons) ? obj.reasons.map((x) => String(x)).slice(0, 12) : [];
    return { verdict, missing, reasons };
  } catch {
    return null;
  }
}

/**
 * 验收一次交付。顺序不可颠倒：机械先判死 → 再语义。
 * 任何异常都收敛成 UNKNOWN（不撒谎成 PASS）。
 */
export async function verifyDeliverable(input: {
  contract: IntentContract;
  artifacts: ArtifactSnapshot;
  userNeed: string;
  llm?: VerifierLlm;
}): Promise<VerifyResult> {
  const mechanical = mechanicalCheck(input.contract, input.artifacts);

  // ① 机械判死：不消耗 LLM，也不给「解释一下就放行」留口子
  if (!mechanical.ok) {
    return {
      verdict: "FAIL",
      mechanical,
      missing: [],
      reasons: mechanical.failures.map((f) => `${f.desc}${f.detail ? `（${f.detail}）` : ""}`),
      usedLlm: false,
    };
  }

  // ② 没有校验员可用：机械通过也只是「没抓到硬伤」，不等于语义达标
  if (!input.llm) {
    return {
      verdict: "UNKNOWN",
      mechanical,
      missing: [],
      reasons: [
        `机械检查全通过（跳过 ${mechanical.skipped.length} 项）`,
        "没有可用的独立校验员：语义达标未判定，按 UNKNOWN 处理，不冒充通过",
      ],
      usedLlm: false,
    };
  }

  const prompt = [
    "【意图契约】",
    contractBrief(input.contract),
    "",
    "【用户原话】",
    input.userNeed.slice(0, 600),
    "",
    "【产物摘要】",
    artifactBrief(input.artifacts),
    "",
    "机械检查已全部通过。请只判语义：产物是否真的实现了契约里的「必须做到」，有没有触犯禁止项。",
  ].join("\n");

  try {
    const r = await input.llm([
      { role: "system", content: VERIFIER_SYSTEM },
      { role: "user", content: prompt },
    ]);
    if (!r?.ok || !r.content?.trim()) {
      return {
        verdict: "UNKNOWN",
        mechanical,
        missing: [],
        reasons: ["独立校验员无响应，语义未判定（不冒充通过）"],
        usedLlm: true,
      };
    }
    const parsed = parseVerdict(r.content);
    if (!parsed) {
      return {
        verdict: "UNKNOWN",
        mechanical,
        missing: [],
        reasons: ["校验员返回无法解析，按 UNKNOWN 处理（不冒充通过）"],
        usedLlm: true,
      };
    }
    return {
      verdict: parsed.verdict,
      mechanical,
      missing: parsed.missing,
      reasons: parsed.reasons.length ? parsed.reasons : [parsed.verdict === "PASS" ? "语义与契约一致" : "语义不达标"],
      usedLlm: true,
    };
  } catch (e) {
    return {
      verdict: "UNKNOWN",
      mechanical,
      missing: [],
      reasons: [`校验员异常：${e instanceof Error ? e.message : String(e)}（按 UNKNOWN 处理）`],
      usedLlm: true,
    };
  }
}

/** 熔断：连续 FAIL 达阈值 → 停手（调用方接着走 honestFailure，别无限重试） */
export function shouldHaltVerification(history: Verdict[], limit = VERIFY_FAIL_LIMIT): boolean {
  if (history.length < limit) return false;
  const tail = history.slice(-limit);
  return tail.every((v) => v === "FAIL");
}

/** 判定文案：给用户看的一句话结论（不粉饰） */
export function verifySummary(r: VerifyResult): string {
  if (r.verdict === "PASS") return "验收通过：机械项全过，独立校验员判定语义与契约一致。";
  if (r.verdict === "FAIL") {
    const items = [...r.missing, ...r.reasons].filter(Boolean).slice(0, 4);
    return `验收未通过：${items.join("；") || "存在未说明的缺失"}`;
  }
  return `验收未定论（UNKNOWN）：${r.reasons.slice(0, 2).join("；") || "证据不足"}`;
}
