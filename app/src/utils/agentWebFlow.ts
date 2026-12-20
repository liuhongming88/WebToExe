// agent store 的「网页桥接事件链」纯逻辑（onCode / onStatus 的纯计算部分）。
//
// 背景：agent.ts 的 onCode（约 235 行）与 onStatus（约 474 行）内部耦合深、
// 含大量无 this 依赖的判定/解析/分类，混在 store 里无法单测。本模块把这些
// 纯函数抽出来（参考 utils/streamLoopGuard.ts 的「纯函数 + 不依赖 Pinia/DOM」模式），
// agent.ts 只保留 this 状态写回与副作用调用（接线层）。
//
// 注意：这些函数只做纯计算，不读写 store、不调 API、不产生副作用。
// 返回类型必须与 agent.ts 原逻辑逐字一致，改一处两边都得过 vue-tsc。

/** 代码事件的最小形状（与 WebAiCode 对齐，仅声明用到的字段，避免强依赖造成循环） */
export interface CodeLike {
  code: string;
  bytes: number;
  source: string;
  afterPrompt: boolean;
  seq?: number;
  ts: number;
  raw?: string;
}

/**
 * 物理去重键：同 seq + 同内容 8 秒内直接丢弃，只留第一次。
 * 真机 12-06 11:12：抓码链路（主抓取 / 提前抓取 / 代码块稳定 / DOM 兜底）在同一秒
 * 各回传一次同一份代码，前端连开 3 次编译，第 3 次按「终止旧构建」把刚启动的 g++
 * 打死（退出码 5、零输出）。此键用于「同 seq + 同首尾 80 字 + 同长度」判重。
 */
export function codeDedupeKey(p: Pick<CodeLike, "code" | "seq" | "bytes">, fallbackSeq: number): string {
  const seq = p.seq ?? fallbackSeq;
  return `${seq}:${p.code.length}:${p.code.slice(0, 80)}:${p.code.slice(-80)}`;
}

/**
 * 意图一致性校验的源文本：平台给网页的 prompt 带包装
 * （「用 C++17 … 代码块外不要写解释。【用户需求】xxx」），只取最后一个包装标记之后的部分，
 * 避免把「代码块外」这类指令词当成需求要素。
 */
export function intentSourceOf(raw: string): string {
  return raw.split(/【用户需求】|用户需求[:：]/).pop()?.trim() || raw;
}

/** 代码来源 → 右侧代码区来源标签 */
export function srcLabelOf(source: string): string {
  if (source === "forced") return "网页强制提取（全页兜底）";
  if (source === "copy-fallback") return "网页复制兜底（剪贴板拼装）";
  if (source === "early") return "网页抓取（生成中提前提取）";
  return "网页抓取";
}

/** 是否「已校验通过的完整代码」，必须无条件进入编译流水线 */
export function isForcedCapture(source: string): boolean {
  return source === "forced" || source === "early" || source === "copy-fallback";
}

export interface ResumeMergeResult {
  /** 是否整页（网页重新输出了整页，直接用新代码，不拼接） */
  fullPage: boolean;
  /** 合并后的完整代码（fullPage 时为 incoming 原样） */
  code: string;
  /** 合并后的字节数 */
  bytes: number;
}

/**
 * 截断续写：这一轮网页给的是「剩余片段」，不是新页面。把片段拼回锚点再进编译，
 * 否则拼图永远缺最后一块。网页若重新输出整页则直接用新代码。
 */
export function mergeResumeTail(anchor: string, incoming: string): ResumeMergeResult {
  const fullPage = /<!doctype|<html[\s>]/i.test(incoming.slice(0, 200));
  if (fullPage) {
    return { fullPage: true, code: incoming, bytes: incoming.length };
  }
  const merged = `${anchor}\n${incoming}`;
  return { fullPage: false, code: merged, bytes: merged.length };
}

/**
 * 假失败防线（真机 21:38）：网页回复区已经在出字（+138/+23 字），
 * 千问/豆包的输入框却没被清空，桥接误报 send-failed；旧逻辑立刻自愈刷新，
 * 把正在生成的回答整页打断，还重发一遍需求。生成中/刚有新增时一律不信这个信号。
 */
export function shouldIgnoreSendFailed(opts: {
  webGenerating: boolean;
  sentSeen: boolean;
  lastTextGrowthAt: number;
  now: number;
}): boolean {
  const { webGenerating, sentSeen, lastTextGrowthAt, now } = opts;
  return (
    webGenerating ||
    sentSeen ||
    (lastTextGrowthAt > 0 && now - lastTextGrowthAt < 8000)
  );
}

export interface PartProgress {
  index: number;
  total: number;
}

/** 分段发送进度：从「第 i/n 段」消息里解析出 i 与 n，未匹配时返回 1/1 */
export function parsePartProgress(message: string): PartProgress {
  const m = /第\s*(\d+)\s*\/\s*(\d+)\s*段/.exec(message);
  return {
    index: m ? Number(m[1]) : 1,
    total: m ? Number(m[2]) : 1,
  };
}

/** 首字延迟（ms）日志文案：网页开始输出时，距「已发送」的耗时 */
export function firstTokenLatencyText(sentAt: number, now: number): string {
  return `网页开始输出，首字延迟 ${now - sentAt}ms`;
}
