#!/usr/bin/env node
// P4 联邦自愈聚合脚本：收集仓库 reports/**/*.json → 去重排序 → 晋升判定 → reports-index.json。
//
// 用法:
//   node aggregate_reports.mjs --in <reports目录> --out <输出目录>
//
// 输入: 收集仓库 clone/拉取后的 reports/（每份报告 `reports/YYYY-MM-DD/<fingerprint>.json`）
// 输出:
//   reports-index.json  已签名产物（供所有机器匿名下行，schema webtoexe.index/1）
//   reports-issue.md    供人工 review 的待修清单
//
// 晋升规则（设计文档 §5）: 同一 fingerprint 下 fix_action.applied=true 且 kind ∈ {config,skill,plugin}
// 的报告 ≥3 台机器一致 → 自动进入 proposed_fixes 供全网应用。kind=source 永不自动下发。
//
// 零依赖（Node ≥18，仅用 fs/path/crypto）。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const opt = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const IN_DIR = opt("--in", path.resolve("reports"));
const OUT_DIR = opt("--out", path.resolve("dist-reports"));
const MIN_REPORTERS = Number(opt("--min-reporters", "3"));
const AUTO_KINDS = new Set(["config", "skill", "plugin"]);

/** 递归收集 .json 报告 */
function collectReports(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...collectReports(p));
    else if (e.name.endsWith(".json") && e.name !== "reports-index.json") out.push(p);
  }
  return out;
}

/** 解析报告；字段校验失败返回 null */
function parseReport(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof r.fingerprint !== "string" || !r.fingerprint) return null;
    if (typeof r.stage !== "string" || typeof r.error_class !== "string") return null;
    return r;
  } catch {
    return null;
  }
}

/** 报告 schema 版本 */
const SCHEMA = "webtoexe.index/1";

function main() {
  if (!fs.existsSync(IN_DIR)) {
    console.error(`[aggregate] 输入目录不存在: ${IN_DIR}`);
    process.exit(2);
  }
  const files = collectReports(IN_DIR);
  console.log(`[aggregate] 扫描 ${files.length} 份报告（${IN_DIR}）`);

  const groups = new Map(); // fingerprint -> {reporters:Set<machine>, fixes:Map<fixKey,count>, first_at, last_at, sample}
  let sources = 0;
  let parsed = 0;

  for (const f of files) {
    const r = parseReport(f);
    if (!r) continue;
    parsed++;
    sources++;
    let g = groups.get(r.fingerprint);
    if (!g) {
      g = { reporters: new Set(), fixes: new Map(), first_at: r.reported_at, last_at: r.reported_at, sample: r };
      groups.set(r.fingerprint, g);
    }
    g.reporters.add(r.machine || "?");
    if (r.reported_at) {
      if (r.reported_at < g.first_at) g.first_at = r.reported_at;
      if (r.reported_at > g.last_at) g.last_at = r.reported_at;
    }
    const fa = r.fix_action;
    if (fa && typeof fa.kind === "string" && fa.applied === true) {
      const key = `${fa.kind}|${fa.target || ""}|${(fa.description || "").slice(0, 120)}`;
      g.fixes.set(key, (g.fixes.get(key) || 0) + 1);
    }
  }

  console.log(`[aggregate] 解析 ${parsed} 份，去重后 ${groups.size} 个独立问题`);

  // 排序: 上报台数 desc → 首次上报时间 asc
  const issues = [...groups.entries()]
    .map(([fingerprint, g]) => ({
      fingerprint,
      stage: g.sample.stage,
      error_class: g.sample.error_class,
      reporters: g.reporters.size,
      first_at: g.first_at,
      last_at: g.last_at,
      sample_signature: (g.sample.signature || "").slice(0, 200),
    }))
    .sort((a, b) => b.reporters - a.reporters || (a.first_at < b.first_at ? -1 : 1));

  // 晋升判定: 同一指纹下某 fix 出现 ≥MIN_REPORTERS 台机器且 kind 可自动 → proposed_fixes
  const proposed = [];
  for (const [fingerprint, g] of groups) {
    const sample = g.sample;
    let best = null;
    for (const [key, count] of g.fixes) {
      if (count >= MIN_REPORTERS && (!best || count > best.count)) best = { key, count };
    }
    if (!best) continue;
    const [kind, target, description] = best.key.split("|");
    if (!AUTO_KINDS.has(kind)) continue; // source 永不自动下发
    proposed.push({
      fingerprint,
      stage: sample.stage,
      error_class: sample.error_class,
      reporters: g.reporters.size,
      fix: { kind, target: target || null, description: description || null },
    });
  }
  proposed.sort((a, b) => b.reporters - a.reporters);

  const index = {
    schema: SCHEMA,
    built_at: new Date().toISOString(),
    sources,
    unique_problems: groups.size,
    proposed_fixes: proposed,
    issues: issues.slice(0, 200), // 人工 review 只带 top 200
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const indexPath = path.join(OUT_DIR, "reports-index.json");
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));

  // 人工待修清单
  const md = [
    `# WebToExeLhm 联邦自愈 · 待修问题清单`,
    ``,
    `生成时间: ${index.built_at} · 报告 ${sources} 份 · 独立问题 ${groups.size} 个 · 可自动下发 ${proposed.length} 个`,
    ``,
    `## 可自动下发（≥${MIN_REPORTERS} 台机器一致，含 config/skill/plugin）`,
    ``,
    ...(proposed.length
      ? proposed.map(
          (p, i) =>
            `${i + 1}. **[${p.stage}] ${p.error_class}** (${p.reporters} 台)\n   - 指纹: ${p.fingerprint}\n   - 修复: ${p.fix.kind} → ${p.fix.target || "(无 target)"}${p.fix.description ? ` · ${p.fix.description}` : ""}`,
        )
      : ["（暂无）"]),
    ``,
    `## 高频问题（按上报台数，含需源码层修复）`,
    ``,
    ...issues.slice(0, 50).map(
      (i, idx) =>
        `${idx + 1}. **[${i.stage}] ${i.error_class}** (${i.reporters} 台) \`${i.fingerprint}\`\n   - ${i.sample_signature || "(无签名信息)"}`,
    ),
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "reports-issue.md"), md);

  console.log(`[aggregate] 输出 → ${indexPath}`);
  console.log(`[aggregate] 独立问题 ${groups.size}，可自动下发 ${proposed.length}，清单 ${path.join(OUT_DIR, "reports-issue.md")}`);
}

main();
