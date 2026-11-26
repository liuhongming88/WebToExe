// 开发者终端「流式行」的纯文本分块：代码围栏 → 代码段；围栏外的本地路径 → 可点击胶囊。
//
// 从 DevTerminal.vue 原样迁出（逻辑零改动），供 DevTimeline.vue 使用。
// 之所以单独成文件：分块逻辑是纯函数、可单测，不该埋在 2000 行的组件里。
//
// 注意：DevTerminal.vue 里另有一套给 Markdown 渲染用的路径识别（splitFilePathTokens），
// 两者正则相同但用途不同，不要合并——Markdown 那套要产出 token，这里只要纯文本分段。

/** 本地路径：盘符开头 / UNC 开头 / file:/// 开头 */
export const FILE_PATH_RE =
  /(?:file:\/\/\/)?(?:[A-Za-z]:[\\/]|\\\\[^\s\\/:*?"<>|]+[\\/])[^\s<>"'`|?*]+/g;
/** 路径尾部紧跟的标点（如 `]`、`。`）不属于路径 */
export const PATH_TRAIL_RE = /[.,;:!?)\]}。，；：！？、）】》]+$/;

export type StreamChunk =
  | { kind: "text"; v: string }
  | { kind: "path"; v: string }
  | { kind: "code"; v: string; lang: string };

function linkifyChunk(text: string, out: StreamChunk[]): void {
  let last = 0;
  FILE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_RE.exec(text))) {
    const start = m.index;
    if (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) continue;
    const body = m[0].replace(/^file:\/\/\//, "");
    const rawPath = body.replace(PATH_TRAIL_RE, "");
    if (rawPath.length < 4 || !/[\\/]/.test(rawPath)) continue;
    if (start > last) out.push({ kind: "text", v: text.slice(last, start) });
    out.push({ kind: "path", v: rawPath });
    last = start + rawPath.length;
  }
  if (last < text.length) out.push({ kind: "text", v: text.slice(last) });
}

const streamChunkCache = new Map<string, StreamChunk[]>();

/** 终端流式行按纯文本渲染（黑客帝国绿字），但保留「代码段 + 路径可点」两种能力 */
export function streamChunks(text: string): StreamChunk[] {
  if (!text) return [];
  const hit = streamChunkCache.get(text);
  if (hit) return hit;
  const out: StreamChunk[] = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("```", i);
    if (start < 0) {
      linkifyChunk(text.slice(i), out);
      break;
    }
    if (start > i) linkifyChunk(text.slice(i, start), out);
    const nl = text.indexOf("\n", start + 3);
    const lang = (nl < 0 ? "" : text.slice(start + 3, nl)).trim().slice(0, 14);
    const end = text.indexOf("```", start + 3);
    if (end < 0) {
      // 代码块还没闭合：剩下的都当代码显示（正在往外冒的代码不能吞掉）
      const body = text.slice(nl < 0 ? start + 3 : nl + 1);
      if (body.trim()) out.push({ kind: "code", v: body, lang });
      // 只有围栏头、正文还没到（模型这轮改走工具调用了）：什么都不渲染，别留个 "cpp" 残影
      break;
    }
    const body = text.slice(nl < 0 ? start + 3 : nl + 1, end);
    if (body.trim()) out.push({ kind: "code", v: body, lang });
    i = end + 3;
  }
  if (streamChunkCache.size > 24) streamChunkCache.clear();
  streamChunkCache.set(text, out);
  return out;
}

/** 胶囊里的文件名（路径可能很长，终端里只显示尾部） */
export function chunkFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}
