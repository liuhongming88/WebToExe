// 圆桌发言回放：把后端返回的 speeches 统一渲染成前端日志行。
//
// 存在理由：编译失败链路与支付页首代链路各自写过一遍完全相同的回放循环，
// 改文案要改两处、加字段要加两处。抽成纯函数后两条链路共用，可单测。
import type { RoundSpeechResult } from "../api/modules/brain";

/** 一条回放日志（对应 LogStore.push 的四个入参）。 */
export interface ReplayLine {
  text: string;
  level: "info" | "ok" | "warn" | "err";
  detail: string;
}

/** 角色 slug → 中文名。后端 title 缺失时兜底，避免日志出现 "pm" 这种裸 slug。 */
export const ROLE_LABEL: Record<string, string> = {
  pm: "PM 产品经理",
  architect: "架构师",
  coder: "编码工程师",
  qa: "质检",
  healer: "自愈修复师",
};

/** 角色展示名：优先后端 title，其次 slug 映射，最后原样。 */
export function roleLabel(sp: Pick<RoundSpeechResult, "role" | "title">): string {
  const title = (sp.title || "").trim();
  if (title) return title;
  return ROLE_LABEL[(sp.role || "").trim().toLowerCase()] ?? sp.role ?? "发言";
}

/**
 * 把发言列表转成回放日志行。
 *
 * - 第二轮发言在标题后标「· 第 2 轮」，否则两轮同名角色在面板里无法区分；
 * - 失败发言（有 note）降为 warn，并把原因拼在标题行，详情仍展示已产出的观点；
 * - 纯函数、无副作用，两条会议链路共用。
 */
export function speechReplayLines(speeches: RoundSpeechResult[] | undefined): ReplayLine[] {
  return (speeches ?? []).map((sp) => {
    const label = roleLabel(sp);
    const round = sp.round ?? 1;
    const roundMark = round > 1 ? ` · 第 ${round} 轮` : "";
    const failed = !!sp.note;
    const tokens = sp.tokens ?? 0;
    const text = `▼ ${label}${roundMark} · ${sp.verdict || "存疑"}（${tokens} tokens）${
      failed ? ` · ${sp.note}` : ""
    }`;
    return {
      text,
      level: failed ? "warn" : "ok",
      detail: sp.viewpoint ?? "",
    };
  });
}
