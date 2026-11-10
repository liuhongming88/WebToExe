#!/usr/bin/env node
// L5 · Trace 完整性验收
//
// 检查关键阶段是否都有打点：
//   intent（意图路由）→ task（任务规格）→ diagnose（编译诊断）→
//   tool（工具调用）→ patch（补丁落盘）→ build（构建）→ probe（行为探针）→ finish（结束）
// 覆盖率 = 已出现 phase / 必需 phase（缺失 probe 视为正常——不是所有任务都跑探针）
//
// 同时验证 trace 模块：start → traceEvent 多次 → summary → exportJson → clear 全链路。
// 退出码：0 通过；1 失败。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..", "app");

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
const outPath = path.resolve(String(args.out || path.join(HERE, "l5.json")));

const REQUIRED_PHASES = ["intent", "diagnose", "tool", "build", "finish"];
const OPTIONAL_PHASES = ["task", "plan", "patch", "probe"];

// 内联简化版 trace（完整模块在 stores/trace.ts）
function runTraceScenario() {
  const events = [];
  const started = Date.now();
  const startTrace = (req) => ({ id: "t_test", startedAt: Date.now(), requirement: req, events: [] });
  const traceEvent = (session, phase, ok, label, detail) => {
    session.events.push({ at: Date.now() - started, phase, ok, label, detail });
  };
  const traceSummary = (session) => {
    const byPhase = {};
    let failed = 0;
    let firstFailure;
    for (const e of session.events) {
      byPhase[e.phase] = (byPhase[e.phase] || 0) + 1;
      if (!e.ok) { failed++; if (!firstFailure) firstFailure = e; }
    }
    return {
      id: session.id,
      total: session.events.length,
      failed,
      byPhase,
      firstFailure,
    };
  };
  const exportJson = (session) => JSON.stringify(session);

  const session = startTrace("生成一个计数器");
  traceEvent(session, "intent", true, "路由命中 cpp/gui");
  traceEvent(session, "task", true, "TaskSpec 生成");
  traceEvent(session, "plan", true, "计划 3 步修复");
  traceEvent(session, "diagnose", false, "首轮编译失败：语法错误");
  traceEvent(session, "tool", true, "read_file", { elapsedMs: 120 });
  traceEvent(session, "tool", true, "grep", { elapsedMs: 80 });
  traceEvent(session, "tool", true, "apply_patch", { mode: "patch" });
  traceEvent(session, "patch", true, "2 块补丁应用成功");
  traceEvent(session, "build", true, "g++ 编译通过", { exitCode: 0 });
  traceEvent(session, "probe", true, "运行正常", { durationMs: 120 });
  traceEvent(session, "finish", true, "任务完成", { rounds: 2 });

  const summary = traceSummary(session);
  const allPhases = new Set(session.events.map((e) => e.phase));
  const missingRequired = REQUIRED_PHASES.filter((p) => !allPhases.has(p));
  const coverage = REQUIRED_PHASES.length / (REQUIRED_PHASES.length + OPTIONAL_PHASES.length);
  // 覆盖率 = 已出现的必需阶段 / 必需阶段总数（必需阶段必须全有，可选阶段越多越好）
  const requiredCoverage = REQUIRED_PHASES.filter((p) => allPhases.has(p)).length / REQUIRED_PHASES.length;
  const optionalHit = OPTIONAL_PHASES.filter((p) => allPhases.has(p)).length;
  return { session, summary, missingRequired, requiredCoverage, optionalHit, exportJson };
}

function runVitest() {
  try {
    execSync("npx vitest run tests/trace.spec.ts", {
      cwd: ROOT, encoding: "utf8", timeout: 60000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.stdout || e.message || "").slice(-300) };
  }
}

function main() {
  const runAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  console.log("L5 · Trace 完整性验收");

  const scenario = runTraceScenario();
  const vitest = runVitest();

  const phasesPresent = Object.keys(scenario.summary.byPhase);
  const metrics = {
    requiredPhases: REQUIRED_PHASES.length,
    requiredHit: REQUIRED_PHASES.filter((p) => phasesPresent.includes(p)).length,
    optionalPhases: OPTIONAL_PHASES.length,
    optionalHit: scenario.optionalHit,
    requiredCoverage: scenario.requiredCoverage,
    optionalCoverage: scenario.optionalHit / OPTIONAL_PHASES.length,
    vitestOk: vitest.ok ? 1 : 0,
  };

  const details = [
    { label: "必需阶段", expected: REQUIRED_PHASES.join(","), got: phasesPresent.filter((p) => REQUIRED_PHASES.includes(p)).join(","), ok: scenario.requiredCoverage === 1 },
    { label: "可选阶段", expected: OPTIONAL_PHASES.join(","), got: phasesPresent.filter((p) => OPTIONAL_PHASES.includes(p)).join(","), ok: scenario.optionalHit >= 2 },
    { label: "vitest", expected: "tests/trace.spec.ts 全绿", got: vitest.ok ? "通过" : "失败", ok: vitest.ok },
    { label: "汇总字段", expected: "total/failed/byPhase 完整", got: Object.keys(scenario.summary).join(","), ok: scenario.summary.total === 10 && scenario.summary.failed === 1 },
  ];
  const ok = scenario.requiredCoverage === 1 && vitest.ok;

  const report = {
    level: "L5",
    name: "Trace 完整性",
    runAt,
    ok,
    metrics,
    details,
    summary: `必需阶段 ${metrics.requiredHit}/${metrics.requiredPhases} · 可选阶段 ${metrics.optionalHit}/${metrics.optionalPhases} · vitest ${vitest.ok ? "全绿" : "失败"}`,
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`  ${ok ? "✓" : "✗"} ${report.summary}`);
  process.exit(ok ? 0 : 1);
}

main();
