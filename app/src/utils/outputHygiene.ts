// 工具输出卫生（capture 全 / filter 晚 / 可检索）——平台自研分层纪律。
//
// 核心：**不要在捕获阶段就截断，否则被砍掉的数据永远找不回来。**
// - 文件类工具（read_file/grep/list_dir…）：源数据本就在磁盘上，截断只是「进上下文的视图」，
//   被截断部分并未丢失——但要明确告诉模型「可用更小粒度重查 / 用 grep 精确定位」。
// - 非文件类工具（run_command/API 输出…）：截断会真的丢数据，提示模型以更小粒度分次取。
//
// 本模块只做纯函数 + 文案，不落盘、不依赖 store（存档层属 B 档，另行接入）。

/** 默认单条工具结果进上下文的字符上限（中文约 2 字符/token，6000 字符 ≈ 3000 token）。 */
export const TOOL_OUTPUT_BUDGET_DEFAULT = 6000;

export type ToolOutputKind = "file" | "generic";

/** 文件类工具：源数据在磁盘，截断不丢数据，可缩小粒度重查。 */
const FILE_QUERY_TOOLS = new Set([
  "read_file",
  "read_batch",
  "grep",
  "list_dir",
  "everything_search",
  "read_self_source",
  "read_skill",
  "syntax_check",
  "search_project_code",
  "scan_project_file_list",
  "read_snapshot_file",
  "list_project_files",
]);

export function toolOutputKind(toolName: string): ToolOutputKind {
  return FILE_QUERY_TOOLS.has(toolName) ? "file" : "generic";
}

export interface TruncatedToolOutput {
  /** 实际进上下文的文本（已截断到 maxChars）。 */
  display: string;
  truncated: boolean;
  totalChars: number;
  /** 截断时附在末尾的找回提示（未截断为空串）。 */
  note: string;
}

/** 截断找回提示：告诉模型「数据没丢、怎么取回来」，而不是丢一句「已截断」就完。 */
export function requeryHint(kind: ToolOutputKind, toolName: string): string {
  if (kind === "file") {
    return `源数据在磁盘未丢失：可缩小 ${toolName} 参数精确重查，或用 grep/list_dir 定位后再取；需完整内容请用更大 maxToolChars。`;
  }
  return `该结果不是文件源，被截断部分未保留；如需完整输出请让 ${toolName} 以更小粒度分次返回。`;
}

/**
 * 按预算处理一条工具结果文本。纯函数、可单测。
 * 超过 maxChars 时：截断 + 附找回提示；未超过：原样返回（note 为空）。
 */
export function truncateToolOutput(
  text: string,
  maxChars: number,
  kind: ToolOutputKind,
  toolName: string,
): TruncatedToolOutput {
  const total = text.length;
  if (total <= maxChars) {
    return { display: text, truncated: false, totalChars: total, note: "" };
  }
  const note = kind === "file"
    ? `\n…（结果已截断，共 ${total} 字符，仅保留前 ${maxChars}。${requeryHint(kind, toolName)}）`
    : `\n…（结果已截断，共 ${total} 字符，已保留头尾两段。${requeryHint(kind, toolName)}）`;
  // 文件类：源数据在磁盘，保留头部即可（按前缀重查）。
  if (kind === "file") {
    return { display: text.slice(0, maxChars), truncated: true, totalChars: total, note };
  }
  // 非文件类：编译器/测试/命令的「结论」几乎总在末尾（error 汇总在最后几行），
  // 只留头部等于把最该看的部分砍掉（真机：cargo 报错全在 tail，模型只看到进度行）。
  // 因此保留头 + 尾，中间折叠。
  const marker = "\n…（中段已省略，末尾保留错误/诊断）…\n";
  const tailChars = Math.max(40, Math.min(Math.floor(maxChars * 0.4), maxChars - marker.length - 40));
  const headChars = Math.max(1, maxChars - marker.length - tailChars);
  const display = `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
  return { display, truncated: true, totalChars: total, note };
}

/** 诊断行特征：编译器 / 测试 / 运行时错误（跨语言：gcc/clang、rustc、tsc、pytest、npm） */
const DIAG_LINE_RE =
  /(^|\s)(error(\[[A-Za-z0-9]+\])?:|error TS\d+|fatal error:|\bERROR\b|panic:|: error\b|failed to compile|SyntaxError|TypeError)/;

/**
 * 从完整输出里抽出「错误行」摘要。截断发生在捕获之后，
 * 所以这里读到的是全量文本——即使错误落在被折叠的中段，也能被提到最前面。
 */
export function diagnosticDigest(text: string, maxLines = 12): string {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && DIAG_LINE_RE.test(l));
  if (!lines.length) return "";
  const uniq = [...new Set(lines)].slice(0, maxLines);
  return `【关键诊断 · 自动提取】\n${uniq.join("\n")}`;
}

/**
 * JSON 载荷专用的诊断摘要：工具结果先 JSON.stringify，换行变成字面 `\n`，
 * 直接按行切会把整段 JSON 当成一行。这里先还原换行再抽错误行。
 */
export function jsonDiagnosticDigest(jsonText: string, maxLines = 12): string {
  return diagnosticDigest(String(jsonText ?? "").replace(/\\r/g, "").replace(/\\n/g, "\n"), maxLines);
}
