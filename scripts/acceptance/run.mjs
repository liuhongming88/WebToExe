#!/usr/bin/env node
// 验收测试统一调度器
//
// 分层矩阵：
//   L1 首轮编译成功率 → 模型原始输出 → 平台校验器（已有 first-pass.mjs）
//   L2 工具闭环 → runModelToolLoop 真实驱动 list_dir/read_file/grep/syntax_check/apply_patch/finish
//   L3 补丁协议 → SEARCH/REPLACE 唯一锚点 / 行号漂移 / 冲突回滚 批量成功率
//   L4 行为验证 → C++ 真跑探针（退出码/stdout）+ H5 jsdom 无头断言
//   L5 Trace 完整性 → intent→plan→diagnose→tool→patch→build→finish 关键阶段均有打点
//
// 用法：
//   node scripts/acceptance/run.mjs                          # mock 模式跑 L1-L5 全套
//   node scripts/acceptance/run.mjs --levels L1,L4 --mock    # 只跑 L1 + L4
//   node scripts/acceptance/run.mjs --gateway http://127.0.0.1:8787/v1  # 真实网关
//   node scripts/acceptance/run.mjs --check-gates            # 未达标则退出码=2
//   node scripts/acceptance/run.mjs --out reports/suite.json # 指定总报告路径
//
// 每层独立超时（默认 10 分钟），任一层失败不阻断后续层。
// 退出码：0 全部通过；1 存在层执行异常；2 门槛未达标。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(2, 20).join("\n"));
  process.exit(0);
}

const levelsArg = String(args.levels || "L1,L2,L3,L4,L5");
const levels = levelsArg.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const mock = Boolean(args.mock) || !args.gateway;
const gateway = String(args.gateway || process.env.ACCEPT_GATEWAY || "http://127.0.0.1:8787/v1").replace(/\/$/, "");
const rounds = Number(args.rounds || 3);
const outDir = path.resolve(String(args.outdir || path.join(HERE, "reports")));
const suiteOut = path.resolve(String(args.out || path.join(outDir, `suite-${stamp()}.json`)));
const checkGates = Boolean(args["check-gates"]);
const baseTimeoutMs = Number(args.timeout || 600000);

function stamp() {
  return new Date().toISOString().replace(/[:.T]/g, "-").slice(0, 19);
}

const LEVELS = {
  L1: { name: "首轮编译成功率", script: path.join(HERE, "first-pass.mjs"), timeoutMs: baseTimeoutMs },
  L2: { name: "工具闭环", script: path.join(HERE, "levels", "l2-tool-loop.mjs"), timeoutMs: Math.min(180000, baseTimeoutMs) },
  L3: { name: "补丁协议", script: path.join(HERE, "levels", "l3-patch-protocol.mjs"), timeoutMs: Math.min(120000, baseTimeoutMs) },
  L4: { name: "行为验证", script: path.join(HERE, "levels", "l4-behavior.mjs"), timeoutMs: Math.min(180000, baseTimeoutMs) },
  L5: { name: "Trace 完整性", script: path.join(HERE, "levels", "l5-trace.mjs"), timeoutMs: Math.min(60000, baseTimeoutMs) },
};

const GATES = {
  L1: { firstPassRate: 0.5, note: "首轮通过率 ≥ 50%" },
  L2: { toolSuccessRate: 0.95, note: "工具调用成功率 ≥ 95%" },
  L3: { patchSuccessRate: 0.95, note: "补丁应用成功率 ≥ 95%" },
  L4: { behaviorPassRate: 0.8, note: "行为验证通过率 ≥ 80%" },
  L5: { traceCompleteness: 0.9, note: "关键阶段打点覆盖率 ≥ 90%" },
};

function runLevel(key) {
  const def = LEVELS[key];
  const childOut = path.join(outDir, `level-${key.toLowerCase()}.json`);
  const scriptArgs = [def.script, "--out", childOut];
  if (mock) scriptArgs.push("--mock", path.join(HERE, "fixtures"));
  scriptArgs.push("--rounds", String(rounds));
  scriptArgs.push("--timeout", String(Math.min(def.timeoutMs, baseTimeoutMs)));
  if (!mock) scriptArgs.push("--gateway", gateway);
  console.log(`\n═══ ${key} · ${def.name}${mock ? " (mock)" : ""} ═══`);
  const r = spawnSync(process.execPath, scriptArgs, {
    cwd: HERE,
    encoding: "utf8",
    timeout: def.timeoutMs,
    windowsHide: true,
  });
  if (r.error) {
    console.error(`  ✗ 启动失败：${r.error.message}`);
    return makeError(key, def.name, `启动失败：${r.error.message}`, childOut);
  }
  if (r.signal) {
    console.error(`  ✗ 超时：被 ${r.signal} 终止`);
    return makeError(key, def.name, `超时终止（>${def.timeoutMs}ms）`, childOut);
  }
  if (r.stderr && r.stderr.trim()) {
    // 有些脚本会往 stderr 打调试日志，只要 exitCode=0 就不算错
    if (r.status !== 0) console.error(`  ✗ stderr: ${r.stderr.slice(-300)}`);
  }
  // 读回 JSON 报告
  if (!existsSync(childOut)) {
    console.error(`  ✗ 未生成 JSON 报告：${childOut}`);
    return makeError(key, def.name, "未生成 JSON 报告", childOut);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(childOut, "utf8"));
  } catch (e) {
    console.error(`  ✗ JSON 解析失败：${e.message}`);
    return makeError(key, def.name, `JSON 解析失败：${e.message}`, childOut);
  }
  report.exitCode = r.status ?? 0;

  // L1 特殊适配：first-pass.mjs 的 JSON 结构与标准层不同，转换成统一格式
  if (key === "L1" && !report.level && report.overall) {
    const o = report.overall;
    report = {
      level: "L1",
      name: "首轮编译成功率",
      runAt: report.runAt,
      ok: o.finalPass === o.total,
      metrics: {
        firstPassRate: Number(o.firstPassRate.toFixed(4)),
        finalPassRate: o.total ? Number((o.finalPass / o.total).toFixed(4)) : 0,
        avgRepairRounds: Number.isFinite(Number(o.avgRounds)) ? Number(o.avgRounds) : 0,
        cppFirstPassRate: Number(report.cpp?.firstPassRate?.toFixed(4) ?? 0),
        h5FirstPassRate: Number(report.h5?.firstPassRate?.toFixed(4) ?? 0),
        totalCases: o.total,
      },
      details: report.cases?.map((c) => ({
        id: c.id,
        lang: c.lang,
        firstPass: c.firstPass,
        finalOk: c.finalOk,
        passRound: c.passRound,
      })) ?? [],
      summary: `首轮 ${o.firstPass}/${o.total}（${(o.firstPassRate * 100).toFixed(1)}%）· 最终 ${o.finalPass}/${o.total} · 平均 ${o.avgRounds} 轮`,
    };
  }
  console.log(`  ${report.ok ? "✓" : "✗"} ${report.summary || def.name}`);
  return report;
}

function makeError(key, name, detail, childOut) {
  const report = {
    level: key,
    name,
    runAt: new Date().toISOString().replace("T", " ").slice(0, 19),
    ok: false,
    metrics: {},
    details: [],
    summary: detail,
    exitCode: 1,
    output: childOut,
  };
  return report;
}

function evaluateGate(key, report) {
  const gate = GATES[key];
  if (!gate) return { ok: true, reason: "无门槛" };
  if (!report.ok) return { ok: false, reason: "层本身执行失败" };
  const metrics = report.metrics || {};
  for (const [metric, threshold] of Object.entries(gate)) {
    if (metric === "note") continue;
    const val = metrics[metric];
    if (typeof val !== "number") continue;
    if (val < threshold) return { ok: false, reason: `${metric}=${val.toFixed(3)} < ${threshold}` };
  }
  return { ok: true, reason: "通过" };
}

function toMarkdown(suite) {
  const rows = suite.levels
    .map((r) => {
      const gate = evaluateGate(r.level, r.report);
      const stat = r.report.metrics || {};
      const m = Object.keys(stat)
        .map((k) => `${k}=${typeof stat[k] === "number" ? Number(stat[k]).toFixed(stat[k] < 1 ? 3 : 0) : stat[k]}`)
        .join(", ") || "—";
      return `| ${r.level} | ${r.name} | ${r.report.ok ? "✓" : "✗"} | ${m} | ${gate.ok ? "✓" : "✗ " + gate.reason} | ${(r.report.summary || "").slice(0, 60)} |`;
    })
    .join("\n");
  const overall = suite.levels.every((r) => r.report.ok) ? "全部通过" : "存在失败";
  const allGatesOk = suite.levels.every((r) => evaluateGate(r.level, r.report).ok);
  return [
    "# 验收测试总报告",
    "",
    `- 时间：${suite.runAt}`,
    `- 模式：${mock ? `mock（fixtures）` : `${gateway}`}`,
    `- 轮次上限：${rounds}`,
    `- 总体：${overall} · 门槛：${allGatesOk ? "全部达标" : "未达标"}`,
    "",
    "## 分层结果",
    "",
    "| 层 | 名称 | 执行 | 关键指标 | 门槛 | 摘要 |",
    "| --- | --- | --- | --- | --- | --- |",
    rows,
    "",
    "## 门槛定义",
    "",
    "| 层 | 门槛 |",
    "| --- | --- |",
    ...Object.entries(GATES).map(([k, v]) => `| ${k} | ${v.note} |`),
    "",
  ].join("\n");
}

function main() {
  mkdirSync(outDir, { recursive: true });
  const runAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  console.log(`验收总调度：${levels.join(", ")} · ${mock ? "mock" : gateway} · ${rounds} 轮上限`);
  const levelReports = [];
  for (const key of levels) {
    if (!LEVELS[key]) {
      console.error(`跳过未知层：${key}`);
      continue;
    }
    levelReports.push({ level: key, name: LEVELS[key].name, report: runLevel(key) });
  }
  const suite = { runAt, mode: mock ? "mock" : "live", gateway, rounds, levels: levelReports };
  writeFileSync(suiteOut, JSON.stringify(suite, null, 2), "utf8");
  const mdOut = suiteOut.replace(/\.json$/, ".md");
  writeFileSync(mdOut, toMarkdown(suite), "utf8");
  console.log(`\n总报告：${suiteOut}\n        ${mdOut}`);

  const allOk = levelReports.every((r) => r.report.ok);
  const allGatesOk = levelReports.every((r) => evaluateGate(r.level, r.report).ok);
  if (!allOk) { process.exit(1); }
  if (checkGates && !allGatesOk) { process.exit(2); }
  process.exit(0);
}

main();
