// 网页首轮协议预算（V8.5）
//
// 背景：网页 AI 输入框单条消息普遍在 2000 字上下，平台早期把「瘦身协议 + TaskSpec +
// 设计增强 + 自举提示 + RAG 上下文」一起塞进去，实测膨胀到 9000+ 字，被拆成 4 段发送；
// 网页 AI 收到 Part 1 就开始作答，后续几段再插进去，表现就是「答非所问、乱搞」。
//
// 策略：首轮协议压进单条消息预算（默认 1900 字，给站点 2000 字上限留余量）；
// 超出时退回「身份 + 铁律 + 需求」最小内核，任务规格能塞下就保留，否则一并舍弃。
// 真正的超长文本（例如大段报错回传）才走附件通道。

/** 首轮网页协议的单条消息目标字符数（站点输入框保守上限 2000，留 100 余量） */
export const WEB_SINGLE_MSG_BUDGET = 1900;

/**
 * 把首轮协议压进单条消息预算。
 *
 * @param core 不含任务规格的最小协议（身份 + 铁律 + 【用户需求】）
 * @param specBlock 结构化任务规格（可空）
 * @param budget 预算字符数
 * @returns 预算内协议；任务规格放不下时返回不含规格的最小内核
 */
export function fitProtocolBudget(
  core: string,
  specBlock: string,
  budget: number = WEB_SINGLE_MSG_BUDGET,
): string {
  const spec = (specBlock || "").trim();
  if (!spec) return core;
  if (!core.includes("\n【用户需求】")) return core;
  // +2 是插入处前后各一个换行
  if (core.length + spec.length + 2 > budget) return core;
  return core.replace("\n【用户需求】", `\n${spec}\n\n【用户需求】`);
}

/** 协议是否已超过单条消息预算（供调用方决定是否打日志/降级） */
export function exceedsSingleMessage(protocol: string, budget: number = WEB_SINGLE_MSG_BUDGET): boolean {
  return protocol.length > budget;
}
