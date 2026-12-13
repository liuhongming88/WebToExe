// read_file 按行分段 —— 纯函数，可单测。
//
// 背景（代码审查 P1-3）：分析车道只抬了 maxToolChars 阈值，但 read_file 属文件类、
// 截断仍只保留头部，>16k 的核心文件照样读不全，模型只能靠猜。
// 后端 readProjectFiles 本来就返回全量文件内容，真正缺的是「前端按行切片」——
// 这里补上：模型可 read_file(path, startLine, endLine) 读任意区域，上下文预算始终可控。
// 纯前端实现：不改 IPC、不改 Rust、无跨端风险。

export interface LineSlice {
  /** 切出的代码（保留原换行） */
  code: string;
  /** 实际起始行（1 基，含） */
  start: number;
  /** 实际结束行（1 基，含） */
  end: number;
  /** 文件总行数 */
  total: number;
  /** 需要提示给模型的信息（如范围被钳制） */
  note?: string;
}

const MAX_LINES_PER_READ = 2000;

/** 归一化：非正整数返回 undefined；钳制到 [1, total] */
function clamp(n: unknown, total: number): number | undefined {
  const v = Number(n);
  // total=0（空文件）时没有任何合法行号，一律返回 undefined（否则 Math.min(1,0)=0 会产出「第 0 行」）
  if (!Number.isFinite(v) || v < 1 || total < 1) return undefined;
  return Math.min(Math.floor(v), total);
}

/**
 * 把文件内容按行切片（1 基、闭区间）。start/end 缺省 = 全文；超界自动钳制。
 * 单次最多 MAX_LINES_PER_READ 行，防止模型一把梭整本源码（上下文预算保护）。
 */
export function sliceByLines(code: string, startLine?: number, endLine?: number): LineSlice {
  const raw = String(code ?? "");
  const lines = raw.split("\n");
  // 去掉最后一个「空行」伪条目（文件以 \n 结尾时 split 会多一个空串）
  const contentLines = lines.length && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  const total = contentLines.length;
  // 空文件：没有任何合法行号。直接返回 0/0（而不是 clamp 出「第 0 行」或「1–1 共 0 行」）
  if (total === 0) return { code: "", start: 0, end: 0, total: 0 };
  const start = clamp(startLine, total) ?? 1;
  const rawEnd = clamp(endLine, total) ?? total;
  let end = rawEnd;
  let note: string | undefined;
  if (start > end) end = start;
  if (end - start + 1 > MAX_LINES_PER_READ) {
    end = start + MAX_LINES_PER_READ - 1;
    note = `单次最多读 ${MAX_LINES_PER_READ} 行（${start}-${end}），继续请用更大的 startLine 分段。`;
  }
  const slice = contentLines.slice(start - 1, end);
  return { code: slice.join("\n"), start, end, total, note };
}

/** 供 read_file 返回值使用的行统计 */
export function lineCount(code: string): number {
  const raw = String(code ?? "");
  const lines = raw.split("\n");
  return lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}
