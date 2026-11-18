// 思想③（借自 NVIDIA Auto Ontology 的 unconstructable 收敛）：
// "重建 N 次仍无效就返回 unconstructable，不给坏结果" —— 映射到平台 ToolLoop 时，
// 不新增 stopReason（保持 tool_error 兼容上层降级链路与既有测试），而是把收敛点的
// 笼统文案升级为结构化「诚实失败」结论：明确宣告无法构造有效结果、附已尝试次数与
// 末次错误、声明不返回半成品。与 ToolLoop 现有「≤2 次修复 → tool_error」策略同构。
//
// 纯函数、零依赖，可在 node 测试环境直接跑。

/** 诚实失败标记：上层可据此从 content 里识别「诚实失败」事件（无需改 stopReason） */
export const HONEST_FAILURE_MARKER = "诚实失败（unconstructable）";

/** 末次错误在文案里的最大字符数，避免超长报错撑爆日志/上下文 */
const LAST_ERROR_MAX = 240;

export interface HonestFailureInput {
  /** 失败的阶段描述，如「工具调用」「自动构建」「构建收尾」 */
  phase: string;
  /** 已尝试次数 */
  attempts: number;
  /** 收敛上限 */
  limit: number;
  /** 保留给上层/测试识别的关键短语（如「无法自动完成构建」），放在结论最前 */
  note: string;
  /** 末次错误（可选，自动截断） */
  lastError?: string;
}

/**
 * 生成结构化「诚实失败」结论。
 * 铁律：N 次仍无有效结果就如实宣告无法构造，绝不把失败/半成品/未证实的结果当答案返回。
 */
export function honestFailureContent(i: HonestFailureInput): string {
  const attempts = Math.max(0, Math.floor(i.attempts));
  const limit = Math.max(1, Math.floor(i.limit));
  const parts: string[] = [
    `${HONEST_FAILURE_MARKER}：${i.note}。`,
    `${i.phase}已尝试 ${attempts}/${limit} 次仍未构造出有效结果。`,
  ];
  const err = String(i.lastError ?? "").trim();
  if (err) {
    parts.push(
      `末次错误：${err.slice(0, LAST_ERROR_MAX)}${err.length > LAST_ERROR_MAX ? "…" : ""}。`,
    );
  }
  parts.push("平台不返回半成品或未经证实的结果，已停止并请人工检查。");
  return parts.join("");
}
