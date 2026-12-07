// utils/livePreview.ts — 网页实时预览的纯函数（选入口 / 变更指纹 / 路径拼装）
//
// 设计动机：H5/网页类项目原先必须「编译成 exe」才能看到效果。这里只做两件事：
//   1. 从项目文件清单里挑一个最像「首页」的 HTML（根 index.html 优先）；
//   2. 用「文件数 + 总字节 + 最新 mtime」算一个变更指纹，轮询到指纹变了就刷新 iframe。
// 不含 IPC / DOM，方便单测（见 tests/live-preview.spec.ts）。

/** 网页入口候选：.html / .htm */
const HTML_RE = /\.html?$/i;

/** 防御性剪枝：即使后端清单里混进了产物/依赖目录，也不当作预览入口 */
const NOISE_DIR_RE =
  /(^|\/)(node_modules|\.git|\.svn|target|dist|build|out|\.wte|\.wte-snapshots|\.next|\.nuxt|__pycache__|\.venv|venv)(\/|$)/i;

/** 示例/测试页：不是用户想要的「首页」，排序时靠后 */
const DEMO_RE = /(^|\/)(__tests__|tests?|specs?|demo|demos|example|examples|sample|samples|fixture|fixtures)(\/|$)/i;

export interface PreviewFileLike {
  path: string;
  bytes: number;
  /** Unix 毫秒；旧后端没有该字段时按 0 处理 */
  mtimeMs?: number;
}

/** 归一化相对路径：统一正斜杠、去掉开头的 ./ 与 / */
export function normalizeRelPath(path: string): string {
  return String(path ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/^\/+/, "");
}

/** 项目里所有可用作预览入口的 HTML（已剪枝噪声目录） */
export function listHtmlEntries(files: PreviewFileLike[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    const rel = normalizeRelPath(f.path);
    if (!rel || !HTML_RE.test(rel) || NOISE_DIR_RE.test(rel)) continue;
    if (rel.endsWith(".min.html")) continue;
    out.push(rel);
  }
  return out;
}

/** 单个入口的优先级分数：越小越优先 */
function entryScore(rel: string): number {
  const lower = rel.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  const depth = lower.split("/").length - 1;
  let score = depth * 2;
  // index 首页最像入口；根目录再减一档
  if (base === "index.html" || base === "index.htm") score -= 3;
  if (depth === 0) score -= 2;
  // public/ 下的入口通常就是最终站点根
  if (lower.startsWith("public/")) score -= 1;
  // 示例 / 测试 / 文档页排后面
  if (DEMO_RE.test(lower)) score += 6;
  if (/(^|\/)docs?\//.test(lower)) score += 3;
  return score;
}

/**
 * 挑一个最像首页的 HTML：根 index.html > 浅层 index.html > 其它浅层页面。
 * 无 HTML 返回 null（调用方展示「还没有网页」空态）。
 */
export function pickHtmlEntry(files: PreviewFileLike[]): string | null {
  const entries = listHtmlEntries(files);
  if (!entries.length) return null;
  const sorted = [...entries].sort(
    (a, b) =>
      entryScore(a) - entryScore(b) ||
      a.length - b.length ||
      a.localeCompare(b),
  );
  return sorted[0] ?? null;
}

/**
 * 项目变更指纹：文件数 + 总字节 + 最新 mtime（毫秒）。
 * 任何一次写盘都会让至少一项变化（改同字节数内容也会更新 mtime）。
 */
export function previewStamp(files: PreviewFileLike[]): string {
  let total = 0;
  let maxMtime = 0;
  for (const f of files) {
    total += Number(f.bytes) || 0;
    const m = Number(f.mtimeMs) || 0;
    if (m > maxMtime) maxMtime = m;
  }
  return `${files.length}:${total}:${maxMtime}`;
}

/** 项目根 + 相对路径 → 绝对路径（统一正斜杠，供 convertFileSrc 使用） */
export function joinPreviewPath(root: string, rel: string): string {
  const r = String(root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const p = normalizeRelPath(rel);
  if (!r) return p;
  if (!p) return r;
  return `${r}/${p}`;
}

/** 给预览 URL 加缓存击穿参数（同一文件每次刷新都当新资源） */
export function withCacheBust(src: string, rev: number): string {
  if (!src) return src;
  const sep = src.includes("?") ? "&" : "?";
  return `${src}${sep}wte_preview=${rev}`;
}

/** 「上次刷新」的人类可读文案（面板底部状态条用） */
export function formatRefreshAt(ts: number | null, now = Date.now()): string {
  if (!ts) return "尚未刷新";
  const diff = Math.max(0, now - ts);
  if (diff < 1000) return "刚刚刷新";
  if (diff < 60_000) return `${Math.round(diff / 1000)} 秒前刷新`;
  return `${Math.round(diff / 60_000)} 分钟前刷新`;
}
