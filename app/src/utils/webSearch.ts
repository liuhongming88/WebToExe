// 联网搜索解析（P1：补齐「只有按 URL 抓取、没有按关键词搜索」的缺口）。
//
// 设计取舍：
// - 不引入需要 API Key 的搜索服务（Bing/SerpAPI 都要 key，离线/内网场景直接不可用）；
// - 复用平台已有的 webAcquire 抓取通道，只负责「把搜索结果页 HTML 解析成结构化列表」；
// - 纯函数，方便单测；抓取失败/被反爬时由调用方决定换引擎或降级。
//
// 支持两种搜索引擎的 HTML 结果页：
// - DuckDuckGo HTML 版（html.duckduckgo.com/html/?q=），默认首选，无 key；
// - Bing 普通结果页（bing.com/search?q=），作为备用。

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

/** 搜索引擎标识 → 结果页 URL 构造器 */
export const SEARCH_ENGINES = ["duckduckgo", "bing"] as const;
export type SearchEngine = (typeof SEARCH_ENGINES)[number];

export function buildSearchUrl(engine: SearchEngine, query: string): string {
  const q = encodeURIComponent(query.trim());
  return engine === "bing"
    ? `https://www.bing.com/search?q=${q}&setlang=zh-CN`
    : `https://html.duckduckgo.com/html/?q=${q}&kl=cn-zh`;
}

/** HTML 实体解码（只覆盖搜索结果页常见的几种 + 数字实体） */
export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** 去掉标签、压缩空白 */
export function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 把结果页里的跳转链接还原成真实目标地址。
 * DDG 会包一层 `//duckduckgo.com/l/?uddg=<encoded>`；Bing 有时包 `bing.com/ck/a?...&u=a1<base64>`（这里只解常见 uddg）。
 */
export function unwrapResultUrl(href: string): string {
  let h = decodeEntities(href || "").trim();
  if (!h) return "";
  if (h.startsWith("//")) h = `https:${h}`;
  try {
    const u = new URL(h, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    // Bing 的 /ck/a 跳转：u=a1<base64url>
    const bingU = u.searchParams.get("u");
    if (bingU && /^a1/.test(bingU)) {
      const b64 = bingU.slice(2).replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
      try {
        const decoded = atob(b64 + pad);
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch {
        /* 解不出就回退原链 */
      }
    }
    return u.toString();
  } catch {
    return "";
  }
}

/** 解析 DuckDuckGo HTML 结果页 */
export function parseDuckDuckGo(html: string, limit = 8): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const linkRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html))) snippets.push(stripTags(sm[1]));

  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = linkRe.exec(html)) && hits.length < limit) {
    const url = unwrapResultUrl(m[1]);
    const title = stripTags(m[2]);
    if (!url || !title) {
      i += 1;
      continue;
    }
    hits.push({ title, url, snippet: snippets[i] ?? "" });
    i += 1;
  }
  return hits;
}

/** 解析 Bing 普通结果页 */
export function parseBing(html: string, limit = 8): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const blockRe = /<li[^>]*class="[^"]*b_algo[^"]*"[\s\S]*?<\/li>/gi;
  const h2Re = /<h2[^>]*>([\s\S]*?)<\/h2>/i;
  const aRe = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
  const pRe = /<p[^>]*>([\s\S]*?)<\/p>/i;
  let bm: RegExpExecArray | null;
  while ((bm = blockRe.exec(html)) && hits.length < limit) {
    const block = bm[0];
    const h2 = block.match(h2Re);
    const a = (h2?.[1] ?? block).match(aRe);
    if (!a) continue;
    const url = unwrapResultUrl(a[1]);
    const title = stripTags(h2?.[1] ?? a[2]);
    if (!url || !title) continue;
    const p = block.match(pRe);
    hits.push({ title, url, snippet: p ? stripTags(p[1]) : "" });
  }
  return hits;
}

/** 按引擎选择解析器 */
export function parseSearchResults(engine: SearchEngine, html: string, limit = 8): WebSearchHit[] {
  return engine === "bing" ? parseBing(html, limit) : parseDuckDuckGo(html, limit);
}

/** 去重（按 URL）并截断 */
export function dedupeHits(hits: WebSearchHit[], limit = 8): WebSearchHit[] {
  const seen = new Set<string>();
  const out: WebSearchHit[] = [];
  for (const h of hits) {
    const key = h.url.replace(/#.*$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
    if (out.length >= limit) break;
  }
  return out;
}
