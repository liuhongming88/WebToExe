// 网页首轮协议预算（V8.5 / V9.2.1 修订）
//
// 背景：网页 AI 输入框单条消息普遍在 2000 字上下，平台早期把「瘦身协议 + TaskSpec +
// 设计增强 + 自举提示 + RAG 上下文」一起塞进去，实测膨胀到 9000+ 字，被拆成 4 段发送；
// 网页 AI 收到 Part 1 就开始作答，后续几段再插进去，表现就是「答非所问、乱搞」。
//
// 策略：首轮协议压进单条消息预算（默认 1900 字，给站点 2000 字上限留余量）；
// 超出时退回「身份 + 铁律 + 需求」最小内核，任务规格能塞下就保留，否则一并舍弃。
// 真正的超长文本（例如大段报错回传）才走附件通道。
//
// V9.2.1 修正：真机出现「协议 14354 字 → 压缩为 317 字」。原因是技能挂载块（mwg / ui /
// mat / tagged / routed）撑爆了预算，压缩时被整块丢弃 —— 连「单文件」「离线可用」
// 「图标必须用资源 ID 1」这类硬约束都一起没了，网页 AI 收到的只剩一句需求。
// 现在压缩时会把各技能块里的**硬约束行**抽出来，按剩余预算塞回需求之前。

/** 首轮网页协议的单条消息目标字符数（站点输入框保守上限 2000，留 100 余量） */
export const WEB_SINGLE_MSG_BUDGET = 1900;

/** 硬约束行的判定：祈使性动词 + 状态标记（✅/⚠️/❌）都算 */
const HARD_RULE_RE = /必须|禁止|不得|严禁|只能|仅允许|强制|一定要|不要用|不能用|不可用|✅|⚠️|❌/;

/**
 * 从技能块里抽取「硬约束行」：压缩协议时技能正文可以丢，但这些行不能丢。
 *
 * @param block 技能挂载块（可能为空）
 * @param exclude 已保留的正文（用于跳过重复约束，避免同一句话出现两遍）
 * @param maxLines 最多保留行数
 * @param maxChars 最多保留字符数
 */
export function extractHardRules(
  block: string,
  exclude = "",
  maxLines = 20,
  maxChars = 800,
): string {
  if (!block || !block.trim()) return "";
  const seen = new Set<string>();
  const kept: string[] = [];
  let chars = 0;
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    // 过短的行是标题/装饰（如「✅」单独一行），单独保留没有信息量
    if (line.length < 8) continue;
    if (!HARD_RULE_RE.test(line)) continue;
    // 已经在本轮正文里的约束不重复塞
    if (exclude.includes(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    if (kept.length >= maxLines || chars + line.length > maxChars) break;
    kept.push(line);
    chars += line.length + 1;
  }
  if (!kept.length) return "";
  return `【技能硬约束 · 必须遵守】\n${kept.join("\n")}`;
}

/**
 * 把首轮协议压进单条消息预算。
 *
 * @param core 不含任务规格的最小协议（身份 + 铁律 + 【用户需求】）
 * @param specBlock 结构化任务规格（可空）
 * @param budget 预算字符数
 * @param rulesBlock 从技能块抽出的硬约束（可空）
 * @returns 预算内协议；规格/约束放不下时按优先级尽力塞入
 */
export function fitProtocolBudget(
  core: string,
  specBlock: string,
  budget: number = WEB_SINGLE_MSG_BUDGET,
  rulesBlock = "",
): string {
  if (!core.includes("\n【用户需求】")) return core;
  // +2 是插入处前后各一个换行
  const room = budget - core.length - 2;
  if (room <= 0) return core;

  const parts: string[] = [];
  let left = room;
  // 任务规格优先级最高：能整块塞下才塞，塞不下就整块放弃（半个 TaskSpec 比没有更糟）
  const spec = (specBlock || "").trim();
  if (spec && spec.length + 2 <= left) {
    parts.push(spec);
    left -= spec.length + 2;
  }
  // 硬约束按行塞：最后一行放不下就丢，避免留下半句约束
  const rules = (rulesBlock || "").trim();
  if (rules && left > 80) {
    const kept: string[] = [];
    let used = 0;
    for (const line of rules.split("\n")) {
      if (!line.trim()) continue;
      if (used + line.length + 1 > left) break;
      kept.push(line);
      used += line.length + 1;
    }
    // 至少保留首行标题 + 一条约束才有意义
    if (kept.length > 1) parts.push(kept.join("\n"));
  }
  if (!parts.length) return core;
  return core.replace("\n【用户需求】", `\n${parts.join("\n\n")}\n\n【用户需求】`);
}

/** 协议是否已超过单条消息预算（供调用方决定是否打日志/降级） */
export function exceedsSingleMessage(protocol: string, budget: number = WEB_SINGLE_MSG_BUDGET): boolean {
  return protocol.length > budget;
}
