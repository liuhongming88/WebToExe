// 工具输出卫生（capture 全 / filter 晚 / 可检索）——context-mode 的分层纪律。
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
  const display = text.slice(0, maxChars);
  return {
    display,
    truncated: true,
    totalChars: total,
    note: `\n…（结果已截断，共 ${total} 字符，仅保留前 ${maxChars}。${requeryHint(kind, toolName)}）`,
  };
}
