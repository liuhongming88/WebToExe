// 文档数字占位符门禁：docs 里的统计数字必须与 qa-stats.json 一致。
//
// 背景：dashboard.html 曾陈旧三周没人发现（AGENTS.md §3）——手抄数字必然漂。
// 现在文档只写 `<!-- QA:key -->值<!-- /QA -->`，由 `npm run qa:stats` 回填；
// 本门禁检查两件事：① key 必须是 qa-stats.json 里真实存在的字段；② 值必须与之一致（提示跑刷新）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const STATS = JSON.parse(
  readFileSync(resolve(__dirname, "../src/data/qa-stats.json"), "utf8"),
) as Record<string, unknown>;

const DOCS = [
  resolve(__dirname, "../../docs/FEATURE_SUMMARY.md"),
  resolve(__dirname, "../../docs/dashboard.html"),
];

const PLACEHOLDER = /<!-- QA:([A-Za-z0-9_]+)(?:#(num|k))? -->([\s\S]*?)<!-- \/QA -->/g;

function formatStat(key: string, format: string | undefined): string | null {
  const v = STATS[key];
  if (typeof v === "string") return v;
  if (typeof v !== "number") return null;
  if (format === "num") return v.toLocaleString("en-US");
  if (format === "k") return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/** 收集所有占位符（文件 → [{key, format, value}]） */
function collect() {
  const out: { file: string; key: string; format?: string; value: string }[] = [];
  for (const file of DOCS) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(PLACEHOLDER)) {
      out.push({ file, key: m[1], format: m[2] || undefined, value: m[3] });
    }
  }
  return out;
}

describe("文档统计数字占位符", () => {
  it("docs 里确实有占位符（防止被整段删掉、退回手抄）", () => {
    const items = collect();
    expect(items.length).toBeGreaterThanOrEqual(10);
  });

  it("占位符 key 必须是 qa-stats.json 的真实字段", () => {
    const unknown = collect()
      .filter((p) => formatStat(p.key, p.format) === null)
      .map((p) => `${p.file.split(/[\\/]/).pop()}: QA:${p.key}`);
    expect(unknown, `未知字段：${unknown.join(", ")}`).toEqual([]);
  });

  it("占位符里的值必须与 qa-stats.json 一致（不一致就跑 npm run qa:stats）", () => {
    const stale = collect()
      .map((p) => ({ ...p, want: formatStat(p.key, p.format) ?? "" }))
      .filter((p) => p.value !== p.want)
      .map((p) => `${p.file.split(/[\\/]/).pop()}: QA:${p.key} 文档=${p.value} 统计=${p.want}`);
    expect(stale, `以下数字已漂移，请跑 npm run qa:stats：\n${stale.join("\n")}`).toEqual([]);
  });
});
