/**
 * 复现闸门 · 纯函数模块（批次 1 / P0）。
 *
 * 目的：编译/运行失败后，AI 别急着猜补丁。runtime / behavior 类失败（闪退、没反应、
 * 输出不对）没有编译器错误码可依赖，一旦直接改代码，往往改三轮才发现理解错了。
 * 复现闸门在补丁循环入口拦截：复现信息（命令 / 输入 / 期望 / 实际）四条不全时，
 * 先落一张复现卡并停下，等用户补全，不进猜测分支。
 *
 * 铁律：编译错误必须放行。编译器自带错误码 + 文件行，本身就是完整复现，拦它只会
 * 拖慢最常见的场景。本模块只拦 runtime / behavior / unknown 三类非编译失败。
 *
 * 本文件零依赖、零 token、零副作用，全部纯函数，可独立单测。
 */

/** 失败信号分类：compile 放行，runtime / behavior 需复现卡，unknown 保守拦截 */
export type FailureSignalKind = "compile" | "runtime" | "behavior" | "unknown";

/** 复现卡：四条必填（command/input/expected/actual），env 辅助、不参与必填判定 */
export interface ReproCard {
  command: string;
  input: string;
  expected: string;
  actual: string;
  env: string;
}

/**
 * 把一段失败原文分类。优先级 compile > runtime > behavior > unknown：
 * 编译错误关键词最硬（error: / undefined reference / ld 返回码），先判；
 * 其次崩溃类（闪退 / segfault / access violation）；再次行为不符类（不对 / 没反应）。
 */
export function classifyFailureSignal(text: string): FailureSignalKind {
  const t = String(text ?? "");
  // 编译 / 链接错误：自带错误码 + 行号，就是完整复现，放行
  if (
    /(:\s*error\b|fatal error|undefined reference|no such file or directory|ld returned|cannot find -l|collect2:|\.cpp:\d+|\.h:\d+|\.c:\d+|\.py:\d+|g\+\+.*error)/i.test(
      t,
    )
  ) {
    return "compile";
  }
  if (
    /(崩溃|闪退|crash|segfault|segmentation fault|access violation|abort\(\)|aborted|stack overflow|运行时错误|runtime error|停止工作|已停止|异常退出|core dumped|panic)/i.test(
      t,
    )
  ) {
    return "runtime";
  }
  if (
    /(不对|不正确|错误结果|不符合|不是想要|应该.{0,20}但|期望|实际.{0,20}与|输出.{0,10}错|乱码|没反应|无响应|没输出|空白|显示.{0,10}错|结果.{0,10}不对|行为.{0,10}不符)/i.test(
      t,
    )
  ) {
    return "behavior";
  }
  return "unknown";
}

/** 从失败原文尽力推断「复现命令」。推不到给空串，由 isReproReady 判缺。 */
export function inferCommand(detail: string, language?: string): string {
  const t = String(detail ?? "");
  const m = t.match(
    /(?:运行|执行|启动|跑|run|execute|launch|open)\s*(?:命令|指令|一下|一次)?\s*[:：]?\s*([^\n,，。;；]{2,80})/i,
  );
  if (m && m[1]?.trim()) return m[1].trim();
  const exe = t.match(/([\w./\\-]+\.exe)\b/i);
  if (exe) return exe[1];
  // 语言兜底：C++ / 控制台默认「编译后运行生成的 exe」
  const lang = (language || "").toLowerCase();
  if (lang === "cpp" || lang === "c++") return "编译通过后运行生成的 .exe";
  return "";
}

/** 从失败原文尽力推断「触发输入」（点了什么 / 输入了什么 / 打开什么）。 */
export function inferInput(detail: string): string {
  const t = String(detail ?? "");
  const m = t.match(
    /(?:输入|键入|点击|按下|打开|选择|填入|进到|进入)\s*(?:了|一下)?\s*[:：]?\s*([^\n,，。;；]{1,80})/i,
  );
  return m?.[1]?.trim() ?? "";
}

/** 从失败原文尽力推断「期望行为」。 */
export function inferExpected(detail: string): string {
  const t = String(detail ?? "");
  const m = t.match(
    /(?:期望|预期|应该|想要|本来要|目标是|希望)\s*[:：]?\s*([^\n,，。;；]{1,120})/i,
  );
  return m?.[1]?.trim() ?? "";
}

/** 从失败原文尽力推断「环境」（系统 / 编译器 / 位数）。 */
export function inferEnv(detail: string, language?: string): string {
  const t = String(detail ?? "");
  const parts: string[] = [];
  const os = t.match(/Windows\s*(?:10|11|7|8)?|Win10|Win11|Win\d+|macOS|Linux/i);
  if (os) parts.push(os[0]);
  const arch = t.match(/\b(x64|x86|64 位|32 位|arm64)\b/i);
  if (arch) parts.push(arch[1]);
  const cc = t.match(/\b(g\+\+|gcc|clang|MinGW|MSVC|Visual Studio \d{4}|python)\b|g\+\+/i);
  if (cc) parts.push(cc[1] || cc[0]);
  if (!parts.length && language) parts.push(language);
  return parts.join(" / ");
}

/**
 * 从失败原文构造复现卡。signal 用于决定 actual 的取法：
 * compile 不需要（外部已放行），这里统一把原文压进 actual 作为兜底记录。
 */
export function buildReproCard(
  signal: FailureSignalKind,
  ctx: { detail: string; language?: string },
): ReproCard {
  const detail = String(ctx.detail ?? "");
  const actual = detail.replace(/\s+/g, " ").trim().slice(0, 240);
  return {
    command: inferCommand(detail, ctx.language),
    input: inferInput(detail),
    expected: inferExpected(detail),
    actual,
    env: inferEnv(detail, ctx.language),
  };
}

/** 复现信息是否齐备：command/input/expected/actual 四条非空才算可复现（env 不强制）。 */
export function isReproReady(card: ReproCard): boolean {
  return [card.command, card.input, card.expected, card.actual].every(
    (v) => String(v ?? "").trim().length > 0,
  );
}

/** 列出缺哪些字段，供提示语精确点名，不做模糊「信息不全」。 */
export function missingReproFields(card: ReproCard): string[] {
  const out: string[] = [];
  if (!String(card.command ?? "").trim()) out.push("复现命令");
  if (!String(card.input ?? "").trim()) out.push("触发输入");
  if (!String(card.expected ?? "").trim()) out.push("期望行为");
  if (!String(card.actual ?? "").trim()) out.push("实际表现");
  return out;
}

/** FNV-1a 32bit：把失败原文压缩成稳定 8 位 hash，同错复用复现卡，不重复问。 */
export function reproHash(text: string): string {
  let h = 0x811c9dc5;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** 复现卡落盘的 Markdown 内容（.wte/repro/<hash>.md）。 */
export function buildReproCardMd(
  card: ReproCard,
  signal: FailureSignalKind,
  rawDetail: string,
): string {
  const kindLabel: Record<FailureSignalKind, string> = {
    compile: "编译错误",
    runtime: "运行崩溃",
    behavior: "行为不符",
    unknown: "未分类失败",
  };
  return [
    `# 复现卡 · ${kindLabel[signal]}`,
    "",
    `- 复现命令：${card.command || "（缺）"}`,
    `- 触发输入：${card.input || "（缺）"}`,
    `- 期望行为：${card.expected || "（缺）"}`,
    `- 实际表现：${card.actual || "（缺）"}`,
    `- 环境：${card.env || "（缺）"}`,
    "",
    "## 原始失败信息",
    "",
    "```text",
    String(rawDetail ?? "").slice(0, 4000),
    "```",
    "",
  ].join("\n");
}
