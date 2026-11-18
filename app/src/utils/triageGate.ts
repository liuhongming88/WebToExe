// 廉价分流门（V8.3 · 借鉴 Cumora 的 small-brain triage，但不额外调模型）
//
// 要解决的问题：每条消息都唤醒大模型 → token 烧光、还会被「谢谢 / 收到 / 表情」触发一堆空转任务。
// Cumora 的做法是先用小模型判「这条是否 actionable」，只有 actionable=true 才唤醒大模型。
//
// 这里不额外调模型（成本 $0、可离线、可单测），改用确定性启发式：
//   - 明确指令动词 / 点名 / 代码块 / 技术问句 → actionable
//   - 纯客套 / 纯表情 / 与上一条高度重复 → 不 actionable
//
// 原则：宁可多唤醒，也不要把真需求判成闲聊（漏判代价远大于多花一次 token）。
// 所以判定阈值偏松：只要命中一个强信号就唤醒。

export interface TriageInput {
  /** 本轮消息文本 */
  text: string;
  /** 同一个员工收到的上一条消息（用于识别重复投喂） */
  lastText?: string;
  /** 是否 @ 了该员工 */
  mentioned?: boolean;
  /** 是否带着未完成的认领任务（有活在手 → 优先唤醒） */
  hasPendingTask?: boolean;
}

export interface TriageResult {
  actionable: boolean;
  /** 0-100：越高越确定需要处理 */
  score: number;
  reason: string;
}

/** 明确的执行类动词：出现即视为真需求 */
const ACTION_VERBS =
  /(写|做|生成|创建|新建|改|修改|修|修复|重构|删|安装|装|配置|部署|编译|打包|跑|运行|测试|测|查|搜|分析|整理|导出|翻译|优化|补|加|实现|排查|核对|对比|校验|上传|下载|替换)/;

/** 技术名词：单独出现不足以唤醒，但配合问句就是真需求 */
const TECH_WORDS =
  /(代码|函数|接口|api|bug|报错|错误|日志|数据库|接口|exe|编译|脚本|页面|组件|部署|依赖|版本|git|提交|环境|路径|配置)/i;

/** 纯客套 / 纯表情 / 纯确认 */
const COURTESY = /^(好|好的|可以|行|嗯|是的|收到|谢谢|感谢|辛苦了|ok|okay|thanks|thx|👍|🙏|😀|😂|好的收到|知道了)[!！。.？?~～\s]*$/i;

/** 连续重复判定：共同字符占比 */
function similarity(a: string, b: string): number {
  const sa = a.replace(/\s+/g, "");
  const sb = b.replace(/\s+/g, "");
  if (!sa || !sb) return 0;
  const setB = new Set(sb);
  let hit = 0;
  for (const ch of new Set(sa)) if (setB.has(ch)) hit++;
  return hit / Math.max(setA(sa), setA(sb));
}
function setA(s: string): number {
  return new Set(s).size;
}

/**
 * 判定这条消息要不要叫醒大模型干活。
 * 打分规则（加权后夹到 0-100）：
 *   @ 点名 +60 / 有未完成任务 +50 / 代码块 +45 / 执行动词 +40 / 技术词 + 问句 +30 / 非客套长文本 +15
 *   重复投喂 -40 / 纯客套 → 直接 0
 */
export function triageMessage(input: TriageInput): TriageResult {
  const text = (input.text ?? "").trim();
  if (!text) return { actionable: false, score: 0, reason: "空消息" };

  if (COURTESY.test(text)) {
    return { actionable: false, score: 0, reason: "纯客套/确认，不需要唤醒" };
  }

  if (input.lastText && input.lastText.trim()) {
    const sim = similarity(text, input.lastText);
    // 高度重复（≥0.85）且没有 @ 点名 → 视为重复投喂
    if (sim >= 0.85 && !input.mentioned) {
      return { actionable: false, score: Math.round(sim * 100), reason: `与上一条高度重复（${Math.round(sim * 100)}%），视为重复投喂` };
    }
  }

  let score = 0;
  const hits: string[] = [];

  if (input.mentioned) {
    score += 60;
    hits.push("被 @ 点名");
  }
  if (input.hasPendingTask) {
    score += 50;
    hits.push("手上有未完成任务");
  }
  if (/```/.test(text)) {
    score += 45;
    hits.push("带代码块");
  }
  if (ACTION_VERBS.test(text)) {
    score += 40;
    hits.push("含执行类动词");
  }
  if (TECH_WORDS.test(text) && /[?？]/.test(text)) {
    score += 30;
    hits.push("技术问句");
  }
  if (text.length >= 15) {
    score += 15;
    hits.push("信息量足够");
  }

  const clamped = Math.max(0, Math.min(100, score));
  // 阈值 40：只要命中执行动词或点名就够（宁可多唤醒）
  const actionable = clamped >= 40;
  return {
    actionable,
    score: clamped,
    reason: actionable
      ? `需要处理：${hits.join("、")}`
      : `暂不唤醒：${hits.length ? hits.join("、") : "没有可执行信号"}`,
  };
}

/** 给面板/日志的一行说明 */
export function triageLine(r: TriageResult): string {
  return `${r.actionable ? "唤醒" : "跳过"}（${r.score} 分）：${r.reason}`;
}
