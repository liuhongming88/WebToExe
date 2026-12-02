// 开发者模式「对话框」的 Markdown 渲染：流式期间只做轻量转义，收尾后再上语法高亮。
//
// 为什么单独成文件：
//   1. 渲染逻辑要同时被 DevTimeline（正文 / 代码卡片）与点击代理（复制代码）复用；
//   2. 流式期间每 100ms 会重渲染一次，语法高亮必须可关闭，否则长代码块会拖慢滚动；
//   3. MarkdownIt 实例只建一次，避免每个组件各注册一份 highlight.js 语言。
import MarkdownIt from "markdown-it";
import hljs from "highlight.js/lib/core";
import cpp from "highlight.js/lib/languages/cpp";
import c from "highlight.js/lib/languages/c";
import python from "highlight.js/lib/languages/python";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import rust from "highlight.js/lib/languages/rust";
import { isImagePath, isTextPath } from "./fileKind";

for (const [name, lang] of Object.entries({ cpp, c, python, javascript, typescript, json, bash, xml, css, rust })) {
  hljs.registerLanguage(name, lang);
}

/** HTML 转义：highlight 回调里不能用 md.utils.escapeHtml，会形成初始化循环引用 */
export function escapeDevHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* —— 聊天流本地路径自动链接 ——
   AI 回复 `[生成完毕：D:/xxx/a.png]` / `[已保存：D:/xxx/b.txt]` 时，把路径渲染成可点击胶囊：
   图片与文本/代码 → 打开壳内预览（Lightbox / 只读面板）；其它文件 → 调系统默认程序打开。
   只处理正文 text token，代码块（fence / code_inline）保持原样。 */
const FILE_PATH_RE =
  /(?:file:\/\/\/)?(?:[A-Za-z]:[\\/]|\\\\[^\s\\/:*?"<>|]+[\\/])[^\s<>"'`|?*]+/g;
const PATH_TRAIL_RE = /[.,;:!?)\]}。，；：！？、）】》]+$/;

function splitFilePathTokens(state: any, tok: any): any[] {
  const text: string = tok.content || "";
  const out: any[] = [];
  let last = 0;
  FILE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_RE.exec(text))) {
    const start = m.index;
    if (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) continue;
    const matched = m[0];
    const body = matched.replace(/^file:\/\/\//, "");
    const raw = body.replace(PATH_TRAIL_RE, "");
    if (raw.length < 4 || !/[\\/]/.test(raw)) continue;
    const consumed = matched.length - (body.length - raw.length);
    if (start > last) {
      const t = new state.Token("text", "", 0);
      t.content = text.slice(last, start);
      t.level = tok.level;
      out.push(t);
    }
    const link = new state.Token("wte_file", "", 0);
    link.content = raw;
    link.meta = { path: raw };
    link.level = tok.level;
    out.push(link);
    last = start + consumed;
  }
  if (!out.length) return [tok];
  if (last < text.length) {
    const t = new state.Token("text", "", 0);
    t.content = text.slice(last);
    t.level = tok.level;
    out.push(t);
  }
  return out;
}

const CODE_COPY_BTN =
  '<button type="button" class="code-copy" title="复制代码" aria-label="复制代码">' +
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" />' +
  "</svg></button>";

/** 当前是否流式中的轻量渲染（不跑 highlight） */
let liveMode = false;

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(code, lang): string {
    const alias = (lang || "").toLowerCase();
    const known = alias && hljs.getLanguage(alias) ? alias : "";
    const label = known.replace(/[^a-z0-9+#._-]/gi, "").slice(0, 14) || "code";
    // 流式期间代码还在增长：跳过 highlight 的整段打分，避免每 100ms 重跑大块代码
    if (liveMode || !known) {
      return `<pre class="code-card is-live"><span class="code-lang">${label}</span>${CODE_COPY_BTN}<code>${escapeDevHtml(code)}</code></pre>`;
    }
    const body = hljs.highlight(code, { language: known, ignoreIllegals: true }).value;
    return `<pre class="code-card"><span class="code-lang">${label}</span>${CODE_COPY_BTN}<code class="hljs">${body}</code></pre>`;
  },
});

md.core.ruler.push("wte_file_paths", (state: any) => {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    const next: any[] = [];
    for (const child of block.children) {
      if (child.type !== "text") next.push(child);
      else next.push(...splitFilePathTokens(state, child));
    }
    block.children = next;
  }
  return true;
});

md.renderer.rules.wte_file = (tokens: any, idx: number) => {
  const path = String(tokens[idx].meta?.path ?? "");
  const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
  const icon = isImagePath(path) ? "🖼" : isTextPath(path) ? "📄" : "📦";
  return `<a class="file-link" href="#" data-file-path="${escapeDevHtml(path)}" title="点击预览：${escapeDevHtml(path)}"><span class="fl-ico">${icon}</span>${escapeDevHtml(name)}</a>`;
};

/** 流式 Markdown 渲染缓存：同一段文本不重复解析（SSE 高频增量时避免每次全量解析卡顿） */
const mdCache = new Map<string, string>();

/**
 * 渲染一条聊天正文。
 * @param text Markdown 原文
 * @param live true = 正在流式输出：不跑语法高亮，保证滚动跟手
 */
export function renderDevMarkdown(text: string, live = false): string {
  if (!text) return "";
  const key = `${live ? 1 : 0}:${text}`;
  const hit = mdCache.get(key);
  if (hit !== undefined) return hit;
  let html = "";
  liveMode = live;
  try {
    html = md.render(text);
  } catch {
    html = escapeDevHtml(text);
  } finally {
    liveMode = false;
  }
  if (mdCache.size > 32) mdCache.clear();
  mdCache.set(key, html);
  return html;
}
