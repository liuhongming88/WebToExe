// agent store 的「编译失败处理」纯逻辑（onBuildFailure 的纯计算部分）。
//
// onBuildFailure（约 298 行）内部含大量无 this 依赖的判定/分类/提取，混在 store 里
// 无法单测。本模块把纯函数抽出（参考 utils/streamLoopGuard.ts 的「纯函数 + 不依赖
// Pinia/DOM」模式），agent.ts 只保留 this 状态写回与副作用调用（接线层）。

export interface BuildLogLike {
  line: string;
}

/** 全量日志拼接：完整 stderr（含 undefined reference / caret 定位行）都会进来 */
export function joinBuildLogs(logs: BuildLogLike[]): string {
  return logs
    .map((l) => l.line.trim())
    .filter(Boolean)
    .join("\n");
}

/** 是否命中「缺头文件 / 缺库 / 未定义符号」，用于外部技能自动进货 */
export function isMissingLibError(detail: string): boolean {
  return /no such file|undefined reference|cannot find -l/i.test(detail);
}

/** 超纲依赖软熔断判定：连续两次因缺失头文件/库符号失败 */
export function isHeavyDepLike(
  detail: string,
  requirement: string,
  heavyDepPattern: RegExp,
): boolean {
  return (
    /no such file|undefined reference/i.test(detail) &&
    (heavyDepPattern.test(detail) || heavyDepPattern.test(requirement))
  );
}

/** 编译器内部崩溃 / ICE 判定（不可归因为页面代码） */
export function isInternalCompilerError(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes("internal compiler error") ||
    lower.includes("ice in ") ||
    lower.includes("fatal error (frontend)") ||
    lower.includes("please submit a bug report")
  );
}

/** 代码被截断判定（「expected '}' at end of input」等），用于触发暴力抓取兜底 */
export function isTruncatedCode(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes("expected '}' at end of input") ||
    lower.includes("expected ';' at end of input") ||
    lower.includes("unterminated")
  );
}

/** 日志首行显示「真正的第一条错误」，而不是笼统的失败头 */
export function firstErrorLine(detail: string): string {
  const lines = detail.split("\n").map((l) => l.trim());
  return (
    lines.find((l) => /error|undefined reference|fatal|no such file/i.test(l)) ??
    lines[0] ??
    ""
  );
}

export interface DepotHint {
  /** 提示文案（超纲熔断时展示） */
  hint: string;
  /** 是否已配置依赖（有 names 时用需求理解里的 fuseHint） */
  configured: boolean;
  /** 依赖名列表（用于提示） */
  names: string[];
}

/**
 * 超纲依赖熔断提示：已配置依赖时用需求理解的 fuseHint，
 * 否则提示建议用 Visual Studio 或补充本地环境。
 */
export function heavyDepHint(depInfo: { names: string[]; fuseHint: string }): string {
  return depInfo.names.length > 0
    ? depInfo.fuseHint
    : "该需求依赖高级系统库，当前平台暂不支持。建议使用 Visual Studio 或补充本地环境后编译。";
}
