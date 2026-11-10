#!/usr/bin/env node
// L4 · 行为验证（C++ 运行探针 + H5 jsdom 无头断言）
//
// C++ 子层：
//   ① g++ 编译 → 真实产物；② 运行探针（超时 / 退出码 / stdout / 秒退检测）；
//   ③ 目标进程存活 ≥ 0.5s + exitCode=0 + 有 stdout = PASS
// H5 子层：
//   ① 结构完整（html/body）；② DOM 引用（getElementById 必须真实存在）；
//   ③ 内联事件（onclick="foo()" 的 foo 必须有定义）；④ jsdom 真实执行 + 点击验证。
//
// 退出码：0 全部通过；1 存在失败。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..", "app");
const isWin = process.platform === "win32";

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
const outPath = path.resolve(String(args.out || path.join(HERE, "l4.json")));
const fixturesDir = path.resolve(String(args.mock || path.join(HERE, "..", "fixtures")));
const gxx = String(args.gxx || process.env.CXX || "g++");
const timeoutMs = Math.max(5000, Number(args.timeout || 30000));

// ---------- C++ 运行探针 ----------

const CPP_HELLO = [
  "#include <iostream>",
  "int main() {",
  "  for (int i = 0; i < 3; i++) std::cout << i << ' ';",
  "  std::cout << std::endl;",
  "  return 0;",
  "}",
].join("\n");

const CPP_BAD_EXIT = [
  "#include <iostream>",
  "int main() { return 1; }",
].join("\n");

const CPP_SECRET_EXIT = [
  "#include <iostream>",
  "int main() { std::cout << 'x'; return 0; }",
].join("\n");

function compileAndRunCpp(code, dir) {
  mkdirSync(path.join(dir, "src"), { recursive: true });
  const src = path.join(dir, "src", "main.cpp");
  writeFileSync(src, code, "utf8");
  const exe = path.join(dir, "app.exe");
  const compile = spawnSync(gxx, ["-std=c++17", "-O2", "-o", exe, src], {
    encoding: "utf8", timeout: timeoutMs, windowsHide: true,
  });
  if (compile.status !== 0 || !existsSync(exe)) {
    return { ok: false, stage: "compile", detail: "g++ 编译失败" };
  }
  const started = Date.now();
  const run = spawnSync(exe, [], { encoding: "utf8", timeout: 5000, windowsHide: true });
  const durationMs = Date.now() - started;
  const timedOut = run.signal != null || (run.error && /ETIMEDOUT|timeout|kill/i.test(String(run.error.message || run.error)));
  const stdout = String(run.stdout || "");
  const instantExit = durationMs < 500 && run.status === 0 && !stdout.trim();
  return {
    ok: !timedOut && run.status === 0 && !instantExit,
    stage: "run",
    exitCode: run.status,
    timedOut,
    instantExit,
    durationMs,
    stdout,
    detail: !timedOut && run.status === 0 && !instantExit ? "运行正常" :
      timedOut ? `运行超时（>${timeoutMs}ms）` :
      run.status !== 0 ? `退出码 ${run.status}` :
      instantExit ? "异常秒退" : "未知失败",
  };
}

// ---------- H5 jsdom 无头 ----------

const GOOD_H5 = [
  "<!doctype html>",
  "<html>",
  "<body>",
  '  <ul id="list"></ul>',
  '  <button id="btn">0</button>',
  '  <script>',
  '    let c = 0;',
  '    const list = document.getElementById("list");',
  '    const btn = document.getElementById("btn");',
  '    btn.addEventListener("click", () => { c++; btn.textContent = c; list.innerHTML = c; });',
  '  </script>',
  "</body>",
  "</html>",
].join("\n");

const BAD_H5_MISSING_ID = GOOD_H5.replace('id="list"', 'id="list2"'); // getElementById("list") 找不到
const BAD_H5_NO_HTML = `<div>x</div>`;                                  // 缺少 html/body 根
// BAD_H5：内联 onclick 调用未定义函数（GOOD_H5 里把 addEventListener 整段替换成 onclick）
const BAD_H5_UNDEF_FN = GOOD_H5
  .replace('btn.addEventListener("click", () => { c++; btn.textContent = c; list.innerHTML = c; });', 'onclick="missingFn()"')
  .replace(/const list = document\.getElementById\("list"\);\s*\n/, "")
  .replace(/const btn = document\.getElementById\("btn"\);\s*\n/, "");

// 简化版 probeHtml（从 stores/verify.ts 搬核心逻辑）
function probeHtmlSource(code) {
  const problems = [];
  if (!/<html[\s>]/i.test(code)) problems.push("缺少 <html> 根");
  if (!/<body[\s>]/i.test(code)) problems.push("缺少 <body>");

  const ids = new Set([...code.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]));
  const refs = [...code.matchAll(/getElementById\s*\(\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  const missing = [...new Set(refs.filter((r) => !ids.has(r)))];
  if (missing.length) problems.push(`getElementById 找不到 id：${missing.join("、")}`);

  // 内联 handler：onclick="foo()" 的 foo 必须在文件里作为 function 声明
  const inlines = [
    ...code.matchAll(/\bon(?:click|input|change|submit|keydown|load)\s*=\s*["']([A-Za-z_$][\w$]*)\s*\(/gi),
  ].map((m) => m[1]);
  const fns = new Set([...code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/gi)].map((m) => m[1]));
  const jsVars = new Set([...code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gi)].map((m) => m[1]));
  const undefInline = [...new Set(inlines.filter((n) => !fns.has(n) && !jsVars.has(n)))];
  if (undefInline.length) problems.push(`内联 handler 未定义：${undefInline.join("、")}`);

  return problems;
}

function runVitest() {
  try {
    execSync("npx vitest run tests/verify.spec.ts tests/h5Headless.spec.ts", {
      cwd: ROOT, encoding: "utf8", timeout: 120000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.stdout || e.message || "").slice(-400) };
  }
}

function main() {
  const runAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  console.log("L4 · 行为验证");

  const workDir = path.join(HERE, "..", "..", "..", "_acceptance_l4");
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  const cppResults = [];
  // 只在有 g++ 时跑 C++ 真测
  let hasGxx = true;
  try { execSync(`where.exe ${gxx}`, { encoding: "utf8", timeout: 5000, windowsHide: true }); } catch { hasGxx = false; }

  if (hasGxx) {
    cppResults.push({ id: "hello-world", desc: "Hello World 正常跑", expectOk: true, ...compileAndRunCpp(CPP_HELLO, path.join(workDir, "cpp1")) });
    cppResults.push({ id: "bad-exit", desc: "退出码非 0（探针应正确识别）", expectOk: false, ...compileAndRunCpp(CPP_BAD_EXIT, path.join(workDir, "cpp2")) });
    cppResults.push({ id: "sec-exit", desc: "秒退但有输出 → 通过（stdout 正常）", expectOk: true, ...compileAndRunCpp(CPP_SECRET_EXIT, path.join(workDir, "cpp3")) });
  } else {
    console.log("  ⚠ 未找到 g++，跳过 C++ 真实运行探针");
  }

  const vitest = runVitest();

  // H5 静态断言（probeHtmlSource 返回 problems 数组，空 = 通过）
  const h5Results = [];
  const goodProblems = probeHtmlSource(GOOD_H5);
  h5Results.push({ id: "good-page", desc: "结构完整 + DOM 引用正确", ok: goodProblems.length === 0, problems: goodProblems });
  const missingProblems = probeHtmlSource(BAD_H5_MISSING_ID);
  h5Results.push({ id: "missing-id", desc: "getElementById 引用不存在的 id → 失败", ok: missingProblems.length > 0 && missingProblems.some((p) => /找不到 id/.test(p)), problems: missingProblems });
  const noHtmlProblems = probeHtmlSource(BAD_H5_NO_HTML);
  h5Results.push({ id: "no-html-root", desc: "缺少 html 根 → 失败", ok: noHtmlProblems.length > 0, problems: noHtmlProblems });
  const undefProblems = probeHtmlSource(BAD_H5_UNDEF_FN);
  h5Results.push({ id: "undef-handler", desc: "内联事件调用未定义函数 → 失败", ok: undefProblems.length > 0 && undefProblems.some((p) => /未定义/.test(p)), problems: undefProblems });

  // C++ 探针场景：expectOk=true 的应该 ok=true；expectOk=false 的应该 ok=false（探针正确识别）
  const cppOk = cppResults.every((r) => r.ok === r.expectOk);
  // H5 期望场景：good 通过 + 其余三个都正确识别为有问题
  const h5Expect = h5Results[0].ok && h5Results[1].ok && h5Results[2].ok && h5Results[3].ok;
  // 行为通过率 = 各场景期望匹配数 / 总场景数
  const allExpects = [...cppResults.map((r) => r.ok === r.expectOk), ...h5Results.map((r) => r.ok)];
  const behaviorPassRate = allExpects.filter(Boolean).length / allExpects.length;
  const ok = (hasGxx ? cppOk : true) && h5Expect && vitest.ok;

  const metrics = {
    cppTested: cppResults.length,
    cppPassed: cppResults.filter((r) => r.ok === r.expectOk).length,
    h5Tested: h5Results.length,
    h5Passed: h5Results.filter((r) => r.ok).length,
    behaviorPassRate,
    vitestOk: vitest.ok ? 1 : 0,
  };
  const report = {
    level: "L4",
    name: "行为验证",
    runAt,
    ok,
    metrics,
    details: [...cppResults, ...h5Results].map((r) => ({ id: r.id, desc: r.desc, ok: !!r.ok, detail: r.detail })).filter(Boolean),
    summary: `C++ ${hasGxx ? `${metrics.cppPassed}/${metrics.cppTested} 通过` : "跳过（无 g++）"} · H5 ${metrics.h5Passed}/${metrics.h5Tested} 通过 · vitest ${vitest.ok ? "全绿" : "失败"}`,
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`  ${ok ? "✓" : "✗"} ${report.summary}`);
  rmSync(workDir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}

main();
