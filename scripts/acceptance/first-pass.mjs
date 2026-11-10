#!/usr/bin/env node
// 首轮编译成功率验收脚本（C++ / H5）
//
// 目的：用「模型原始输出 → 平台校验器」的端到端链路，量化 P0 改造前后的首轮通过率。
//   C++：g++ -std=c++17 实际编译，产出 exe 才算通过；
//   H5 ：单文件结构、外链、C++ 残留、内联脚本语法四项静态验收。
//
// 用法：
//   node scripts/acceptance/first-pass.mjs                    # 全部用例，真实网关
//   node scripts/acceptance/first-pass.mjs --lang cpp --rounds 3
//   node scripts/acceptance/first-pass.mjs --gateway http://127.0.0.1:8787/v1 --model local
//   node scripts/acceptance/first-pass.mjs --mock scripts/acceptance/fixtures --only cpp_hello_console
//
// 退出码：0 全部最终通过；1 存在最终失败；2 首轮通过率低于 --min-first-pass。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === "win32";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 18).join("\n"));
  process.exit(0);
}

const gateway = String(args.gateway || process.env.ACCEPT_GATEWAY || "http://127.0.0.1:8787/v1").replace(/\/$/, "");
const apiKey = String(args.key || process.env.ACCEPT_KEY || "sk-local");
const rounds = Math.max(1, Number(args.rounds || 3));
const langFilter = String(args.lang || "all");
const only = args.only ? String(args.only).split(",").map((s) => s.trim()).filter(Boolean) : null;
const mockDir = args.mock ? path.resolve(String(args.mock)) : "";
const outDir = path.resolve(String(args.outdir || path.join(HERE, "reports")));
const explicitOut = args.out ? path.resolve(String(args.out)) : "";
const gxx = String(args.gxx || process.env.CXX || "g++");
const timeoutMs = Math.max(5000, Number(args.timeout || 180000));
const minFirstPass = Number(args["min-first-pass"] || 0);
const keepWork = Boolean(args.keep);

function loadCases() {
  const files =
    langFilter === "cpp"
      ? ["cpp.json"]
      : langFilter === "h5" || langFilter === "html"
        ? ["h5.json"]
        : ["cpp.json", "h5.json"];
  const cases = [];
  for (const f of files) {
    const list = JSON.parse(readFileSync(path.join(HERE, "cases", f), "utf8"));
    for (const c of list) cases.push({ ...c, lang: c.lang || (f === "cpp.json" ? "cpp" : "h5") });
  }
  let out = only ? cases.filter((c) => only.includes(c.id)) : cases;
  // mock 模式下自动过滤存在 fixture 的用例
  if (mockDir) {
    out = out.filter((c) => existsSync(path.join(mockDir, `${c.id}.txt`)));
    if (!out.length) {
      console.error(`mock 目录 ${mockDir} 中没有匹配的 fixture`);
      process.exit(1);
    }
  }
  return out;
}

/** 从模型输出中提取代码块：优先匹配目标语言，其次任意围栏；未闭合围栏按截断处理 */
function extractCode(text, lang) {
  const raw = String(text || "");
  const blocks = [...raw.matchAll(/```([a-zA-Z0-9+#._-]*)[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => ({
    tag: (m[1] || "").toLowerCase(),
    code: m[2],
  }));
  const want = lang === "cpp" ? ["cpp", "c++", "cc", "cxx"] : ["html", "htm"];
  const hit = blocks.find((b) => want.includes(b.tag)) || blocks[0];
  if (hit && hit.code.trim()) return hit.code.trim();
  // 输出被 max_tokens 截断时围栏没有闭合：剥掉开头围栏，保留已生成部分交给校验器判定
  const open = raw.match(/```[a-zA-Z0-9+#._-]*[ \t]*\r?\n([\s\S]*)$/);
  const body = open ? open[1] : raw;
  return body.replace(/```\s*$/, "").trim();
}

async function pickModel() {
  if (args.model || process.env.ACCEPT_MODEL) return String(args.model || process.env.ACCEPT_MODEL);
  try {
    const res = await fetch(`${gateway}/models`, { signal: AbortSignal.timeout(8000) });
    const j = await res.json();
    return j?.data?.[0]?.id || "local";
  } catch {
    return "local";
  }
}

async function chat(model, messages) {
  const res = await fetch(`${gateway}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, temperature: 0.2, max_tokens: 8192, stream: false }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`网关 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  const content = j?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("网关返回空内容");
  return content;
}

function systemPrompt(lang) {
  const base = "你是资深工程师，只输出一个完整代码块，代码块之前不要任何解释。";
  return lang === "cpp"
    ? [
        base,
        "目标环境：Windows + 纯净 MinGW g++ 13.2，C++17，不允许第三方库。",
        "禁止 Linux/POSIX 头文件；禁止 L\"宽字符\"；所有头文件显式 include；",
        "使用 Win32 API 时包含 <windows.h> 并给出完整 WinMain/main 与消息循环。",
      ].join("\n")
    : [
        base,
        "目标：单文件 index.html（HTML + CSS + JS 全内联），浏览器直接打开可运行。",
        "禁止任何 http(s) 外链（CDN / 字体 / 图片）；禁止 C++ 语法；必须响应式。",
      ].join("\n");
}

/**
 * Node 侧复刻版：平台级物理注入 Win32 GUI 美化代码
 * （与 Rust 端 inject_gui_beautifiers 同职责，避免死循环）
 *
 * 注入策略：能匹配锚点就物理插入，匹配不到就返回 WARN——**绝不拒绝落盘**
 *
 * 4 项美化 + 锚点：
 *   ① LoadIcon + WM_SETICON        → wc.hInstance = ...; 行末 + CreateWindowEx 后下一行
 *   ② CreateRoundRectRgn+SetWindowRgn → ShowWindow/UpdateWindow 前
 *   ③ CreateFont("微软雅黑") + WM_SETFONT → case WM_CREATE: 内 break; 前
 *   ④ CreateSolidBrush + WM_ERASEBKGND/WM_CTLCOLORSTATIC → case WM_CREATE 内 break 前 + switch default 前
 *
 * @returns {{ code: string, msgs: string[] }} msgs 为 [FIX]/[WARN] 列表
 */
function injectGuiBeautifiers(code) {
  let src = code;
  const msgs = [];
  const lower = src.toLowerCase();

  // 只对真实 Win32 窗口程序生效（WinMain + CreateWindow）
  const isGui = /winmain|wwinmain/.test(lower) && /createwindowex?\s*\(/.test(lower);
  if (!isGui) return { code: src, msgs };

  // --- ① 应用图标：wc.hIcon + WM_SETICON ---
  if (!lower.includes("loadicon")) {
    const iconAnchor = src.toLowerCase().indexOf("wc.hinstance");
    if (iconAnchor >= 0) {
      const lineEnd = src.indexOf("\n", iconAnchor);
      const pos = lineEnd < 0 ? src.length : lineEnd;
      const indent = extractIndent(src, iconAnchor);
      src = src.slice(0, pos) +
        `${indent}wc.hIcon   = LoadIcon(hInstance, MAKEINTRESOURCE(1));\n${indent}wc.hIconSm = LoadIcon(hInstance, MAKEINTRESOURCE(1));\n` +
        src.slice(pos);
      msgs.push("[FIX] 已物理注入 wc.hIcon/wc.hIconSm 应用图标");
    } else {
      msgs.push("[WARN] 缺少 LoadIcon 应用图标，锚点未匹配，已放行编译");
    }

    // WM_SETICON：在 CreateWindowEx 之后、ShowWindow 之前注入
    const cwPos = src.toLowerCase().indexOf("createwindowex");
    if (cwPos >= 0) {
      const cwLineEnd = src.indexOf("\n", cwPos);
      const insertPos = cwLineEnd < 0 ? src.length : cwLineEnd;
      const indent = extractIndent(src, insertPos);
      src = src.slice(0, insertPos) +
        `${indent}// WebToExe 自动注入：WM_SETICON\n` +
        `${indent}SendMessage(hwnd, WM_SETICON, ICON_BIG,   (LPARAM)LoadIcon(hInstance, MAKEINTRESOURCE(1)));\n` +
        `${indent}SendMessage(hwnd, WM_SETICON, ICON_SMALL, (LPARAM)LoadIcon(hInstance, MAKEINTRESOURCE(1)));\n` +
        src.slice(insertPos);
      msgs.push("[FIX] 已物理注入 WM_SETICON");
    }
  }

  // --- ② 圆角窗口：从 CreateWindowEx 提取宽高 ---
  if (!lower.includes("createroundrectrgn") || !lower.includes("setwindowrgn")) {
    const size = extractWindowSize(src);
    const [w, h] = size ? [size.w + 1, size.h + 1] : [521, 381];
    const rgnPos = Math.max(
      src.toLowerCase().indexOf("showwindow"),
      src.toLowerCase().indexOf("updatewindow"),
      src.length
    );
    if (rgnPos >= 0) {
      const indent = extractIndent(src, rgnPos);
      src = src.slice(0, rgnPos) +
        `${indent}// WebToExe 自动注入：圆角窗口\n` +
        `${indent}SetWindowRgn(hwnd, CreateRoundRectRgn(0, 0, ${w}, ${h}, 28, 28), TRUE);\n` +
        src.slice(rgnPos);
      msgs.push("[FIX] 已物理注入圆角窗口（28px）");
    } else {
      msgs.push("[WARN] 缺少 CreateRoundRectRgn 圆角，锚点未匹配，已放行编译");
    }
  }

  // --- ③ 微软雅黑字体：在 WM_CREATE break 前 ---
  if (!lower.includes("createfont")) {
    const breakPos = findBreakInCase(lower, "wm_create");
    if (breakPos >= 0) {
      const indent = extractIndent(src, breakPos);
      const blockIndent = indent + "    ";
      src = src.slice(0, breakPos) +
        `${blockIndent}// WebToExe 自动注入：微软雅黑字体\n` +
        `${blockIndent}static HFONT __wte_font = CreateFont(-18,0,0,0,FW_BOLD,0,0,0,\n` +
        `${blockIndent}    GB2312_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,\n` +
        `${blockIndent}    CLEARTYPE_QUALITY,DEFAULT_PITCH,"微软雅黑");\n` +
        `${blockIndent}SendMessage(hwnd, WM_SETFONT, (WPARAM)__wte_font, TRUE);\n` +
        src.slice(breakPos);
      msgs.push("[FIX] 已物理注入微软雅黑字体");
    } else {
      msgs.push("[WARN] 缺少 CreateFont 微软雅黑字体，WM_CREATE break 锚点未匹配，已放行编译");
    }
  }

  // --- ④ 浅色背景刷 ---
  if (!lower.includes("wm_erasebkgnd") && !lower.includes("wm_ctlcolorstatic")) {
    // 4a: WM_CREATE 内创建 static HBRUSH
    const breakPos = findBreakInCase(src.toLowerCase(), "wm_create");
    if (breakPos >= 0) {
      const indent = extractIndent(src, breakPos);
      const blockIndent = indent + "    ";
      src = src.slice(0, breakPos) +
        `${blockIndent}// WebToExe 自动注入：浅色背景刷\n` +
        `${blockIndent}static HBRUSH __wte_bgbrush = CreateSolidBrush(RGB(248, 250, 252));\n` +
        src.slice(breakPos);
      msgs.push("[FIX] 已物理注入浅色背景刷 HBRUSH 创建");
    }

    // 4b: switch(message) default: 之前插入两个 case
    const defaultPos = findSwitchDefault(src);
    if (defaultPos >= 0) {
      const indent = extractIndent(src, defaultPos);
      src = src.slice(0, defaultPos) +
        `${indent}// WebToExe 自动注入：WM_ERASEBKGND + WM_CTLCOLORSTATIC\n` +
        `${indent}case WM_ERASEBKGND: { FillRect((HDC)wParam, NULL, __wte_bgbrush); return 1; }\n` +
        `${indent}case WM_CTLCOLORSTATIC: { SetBkColor((HDC)wParam, RGB(248,250,252)); return (LRESULT)__wte_bgbrush; }\n\n` +
        src.slice(defaultPos);
      msgs.push("[FIX] 已物理注入 WM_ERASEBKGND/WM_CTLCOLORSTATIC 处理");
    } else {
      msgs.push("[WARN] 缺少 WM_ERASEBKGND/WM_CTLCOLORSTATIC，switch default 锚点未匹配，已放行编译");
    }
  }

  return { code: src, msgs };
}

/** 提取给定位置所在行的缩进 */
function extractIndent(src, pos) {
  const lineStart = src.lastIndexOf("\n", pos) + 1;
  let i = lineStart;
  while (i < pos && (src[i] === " " || src[i] === "\t")) i++;
  return src.slice(lineStart, i);
}

/** 在 CreateWindowEx 调用参数里提取宽高（第 7、8 个参数，从 0 起） */
function extractWindowSize(src) {
  const m = src.match(/createwindowex[aw]?\s*\(([^)]*)\)/i);
  if (!m) return null;
  const parts = m[1].split(",");
  if (parts.length < 8) return null;
  const w = parseInt(parts[6].trim(), 10);
  const h = parseInt(parts[7].trim(), 10);
  if (Number.isNaN(w) || Number.isNaN(h)) return null;
  return { w, h };
}

/** 在 case <label>: ... break; 里找到 break 行的起始位置 */
function findBreakInCase(lower, label) {
  const caseLabel = `case ${label}`;
  let casePos = -1;
  while (true) {
    const hit = lower.indexOf(caseLabel, casePos + 1);
    if (hit < 0) return -1;
    // 确认是独立 case（前面是 ; { \n 或文件头）
    const prev = hit > 0 ? lower[hit - 1] : "";
    if (/[\n;{]/.test(prev) || hit === 0) {
      const rest = lower.slice(hit);
      const breakIdx = rest.indexOf("break");
      if (breakIdx < 0) return -1;
      // break 后必须有 ; 或换行才算有效
      const afterBreak = hit + breakIdx + "break".length;
      const afterChar = lower[afterBreak] || "";
      if (/[;\s]/.test(afterChar)) return hit + breakIdx;
    }
    casePos = hit;
  }
}

/** 在 switch(message) { ... default: 里找到 default 行起始位置 */
function findSwitchDefault(src) {
  const lower = src.toLowerCase();
  const switchPos = lower.indexOf("switch");
  if (switchPos < 0) return -1;
  const braceOpen = lower.indexOf("{", switchPos);
  if (braceOpen < 0) return -1;
  const rest = lower.slice(braceOpen);
  const defaultRel = rest.indexOf("default");
  if (defaultRel < 0) return -1;
  const defaultAbs = braceOpen + defaultRel;
  return src.lastIndexOf("\n", defaultAbs) + 1;
}

function compileCpp(code, dir) {
  // 1) 先跑平台级物理注入（与 Rust 端 write_code 链路同职责）
  const injected = injectGuiBeautifiers(code);
  const finalCode = injected.code;

  // 2) 落盘 + 编译
  mkdirSync(path.join(dir, "src"), { recursive: true });
  const src = path.join(dir, "src", "main.cpp");
  writeFileSync(src, finalCode, "utf8");
  const exe = path.join(dir, "app.exe");
  const gui = /WinMain|wWinMain|CreateWindow/i.test(finalCode);
  const flags = ["-std=c++17", "-O2", "-finput-charset=UTF-8", "-o", exe, src];
  if (gui && isWin) flags.push("-mwindows", "-luser32", "-lgdi32", "-lcomctl32", "-lole32");
  const r = spawnSync(gxx, flags, { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  const output = `${r.stderr || ""}${r.stdout || ""}${r.error ? String(r.error.message || r.error) : ""}`;
  const ok = r.status === 0 && existsSync(exe);

  // 注入信息也带进去——让失败时能知道是不是注入出了问题
  const injectSummary = injected.msgs.length
    ? ` · 注入: ${injected.msgs.filter((m) => m.startsWith("[FIX]")).length}项FIX / ${injected.msgs.filter((m) => m.startsWith("[WARN]")).length}项WARN`
    : "";

  return {
    ok,
    stage: "compile",
    output: ok ? "" : output || "编译失败（无输出）",
    detail: ok
      ? `g++ 编译通过${injectSummary}`
      : `g++ 编译失败${injectSummary}`,
    injectMsgs: injected.msgs,
  };
}

function validateH5(code) {
  const problems = [];
  if (!/<!doctype\s+html>/i.test(code)) problems.push("缺少 <!DOCTYPE html>");
  if (!/<html[\s>]/i.test(code)) problems.push("缺少 <html>");
  if (!/<\/html>\s*$/i.test(code.trim())) problems.push("缺少 </html> 或未闭合");
  if (/#include\s*[<"]|std::|\bint\s+main\s*\(/.test(code)) problems.push("混入 C++ 语法");
  const external = [
    ...code.matchAll(/(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)/gi),
    ...code.matchAll(/url\(\s*["']?(https?:\/\/[^"')\s]+)/gi),
    ...code.matchAll(/@import\s+(?:url\()?["']?(https?:\/\/[^"')\s]+)/gi),
  ].map((m) => m[1]);
  if (external.length) problems.push(`存在外链资源：${[...new Set(external)].slice(0, 3).join(", ")}`);
  if (code.length < 800) problems.push(`代码过短（${code.length} 字节），疑似片段`);
  if (!/<style[\s>]/i.test(code)) problems.push("缺少内联 <style>");

  // 内联脚本语法检查（classic script；module 脚本跳过以避免 import/export 误报）
  const scripts = [...code.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  let checked = 0;
  for (const [, attrs, body] of scripts) {
    if (/type\s*=\s*["']module["']/i.test(attrs)) continue;
    if (!body.trim()) continue;
    checked++;
    try {
      new vm.Script(body, { filename: "inline-script.js" });
    } catch (e) {
      problems.push(`内联脚本语法错误：${String(e.message).slice(0, 160)}`);
      break;
    }
  }
  if (!checked) problems.push("没有可执行的内联 <script>");

  return {
    ok: problems.length === 0,
    stage: "static",
    output: problems.join("\n"),
    detail: problems.length ? problems[0] : `静态验收通过（脚本 ${checked} 段）`,
  };
}

function validate(c, code, dir) {
  if (c.lang === "cpp") return compileCpp(code, dir);
  writeFileSync(path.join(dir, "index.html"), code, "utf8");
  return validateH5(code);
}

function repairPrompt(c, attempt, verdict, code) {
  return [
    `【第 ${attempt} 轮未通过平台验收】${verdict.detail}`,
    "【校验输出】",
    String(verdict.output || "").slice(0, 4000) || "(无输出)",
    c.lang === "cpp"
      ? "【要求】修复编译错误后输出完整 C++ 代码块；只使用 C++17 标准库与 Win32 API，不要省略任何 include。"
      : "【要求】修复后输出完整单文件 HTML 代码块；禁止外链资源与 C++ 语法。",
    "【上一次代码（供定位，不要照抄错误部分）】",
    `\`\`\`${c.lang === "cpp" ? "cpp" : "html"}`,
    code.slice(0, 12000),
    "```",
  ].join("\n");
}

async function runCase(c, model) {
  const dir = path.join(outDir, "work", c.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const messages = [
    { role: "system", content: systemPrompt(c.lang) },
    { role: "user", content: c.prompt },
  ];
  const record = { id: c.id, lang: c.lang, title: c.title, attempts: [], firstPass: false, finalOk: false, passRound: 0, code: "" };

  for (let attempt = 1; attempt <= rounds; attempt++) {
    let raw;
    try {
      raw = mockDir
        ? readFileSync(path.join(mockDir, `${c.id}.txt`), "utf8")
        : await chat(model, messages);
    } catch (e) {
      record.attempts.push({ attempt, ok: false, stage: "model", detail: `模型调用失败：${e.message}`, output: "" });
      break;
    }
    const code = extractCode(raw, c.lang);
    record.code = code;
    const verdict = validate(c, code, dir);
    // 围栏数量为奇数 = 模型输出在中途被 max_tokens 截断（这属于首轮失败的真实原因之一）
    const truncated = (raw.match(/```/g) || []).length % 2 === 1;
    if (truncated) verdict.detail = `模型输出被 max_tokens 截断 · ${verdict.detail}`;
    record.attempts.push({ attempt, ok: verdict.ok, stage: verdict.stage, truncated, detail: verdict.detail, output: verdict.output.slice(0, 4000) });
    process.stdout.write(`  [${c.id}] 第 ${attempt} 轮：${verdict.ok ? "PASS" : `FAIL · ${verdict.detail}`}\n`);
    if (verdict.ok) {
      record.finalOk = true;
      record.passRound = attempt;
      record.firstPass = attempt === 1;
      break;
    }
    messages.push({ role: "assistant", content: `\`\`\`${c.lang === "cpp" ? "cpp" : "html"}\n${code}\n\`\`\`` });
    messages.push({ role: "user", content: repairPrompt(c, attempt + 1, verdict, code) });
  }
  if (!keepWork && record.finalOk) rmSync(dir, { recursive: true, force: true });
  return record;
}

function pct(n, d) {
  return d ? `${((n / d) * 100).toFixed(1)}%` : "0%";
}

function summarize(records, meta) {
  const stat = (list) => {
    const total = list.length;
    const first = list.filter((r) => r.firstPass).length;
    const pass = list.filter((r) => r.finalOk);
    const avg = pass.length ? (pass.reduce((a, r) => a + r.passRound, 0) / pass.length).toFixed(2) : "—";
    return { total, firstPass: first, firstPassRate: total ? first / total : 0, finalPass: pass.length, avgRounds: avg };
  };
  return {
    ...meta,
    overall: stat(records),
    cpp: stat(records.filter((r) => r.lang === "cpp")),
    h5: stat(records.filter((r) => r.lang === "h5")),
    cases: records,
  };
}

function toMarkdown(s) {
  const line = (label, x) =>
    `| ${label} | ${x.firstPass}/${x.total} | ${pct(x.firstPass, x.total)} | ${x.finalPass}/${x.total} | ${x.avgRounds} |`;
  const rows = s.cases
    .map((r) => {
      const fail = r.attempts.find((a) => !a.ok);
      const reason = r.finalOk && r.firstPass ? "—" : (fail?.detail || "—").replace(/\|/g, "\\|").slice(0, 90);
      return `| ${r.id} | ${r.lang} | ${r.firstPass ? "✅" : r.finalOk ? "⭕" : "❌"} | ${r.passRound || "—"} | ${reason} |`;
    })
    .join("\n");
  const failDetail = s.cases
    .filter((r) => !r.finalOk)
    .map(
      (r) =>
        `### ${r.id} · ${r.title}\n\n${r.attempts
          .map((a) => `- 第 ${a.attempt} 轮（${a.stage}）：${a.detail}\n\`\`\`\n${a.output.slice(0, 1200)}\n\`\`\``)
          .join("\n")}`,
    )
    .join("\n\n");
  return [
    "# 首轮编译成功率验收报告",
    "",
    `- 时间：${s.runAt}`,
    `- 模式：${s.mode}${s.mode === "mock" ? `（${s.mockDir}）` : `（${s.gateway} · ${s.model}）`}`,
    `- 轮次上限：${s.rounds}`,
    "",
    "## 总览",
    "",
    "| 范围 | 首轮通过 | 首轮通过率 | 最终通过 | 平均通过轮次 |",
    "| --- | --- | --- | --- | --- |",
    line("全部", s.overall),
    line("C++", s.cpp),
    line("H5", s.h5),
    "",
    "## 用例明细",
    "",
    "| 用例 | 语言 | 首轮 | 通过轮次 | 首轮失败原因 |",
    "| --- | --- | --- | --- | --- |",
    rows,
    "",
    failDetail ? `## 最终失败明细\n\n${failDetail}` : "",
    "",
    "> 说明：C++ 以真实 g++ 编译 + 产物存在为通过；H5 以结构 / 外链 / C++ 残留 / 内联脚本语法四项静态验收为通过。",
    "",
  ].join("\n");
}

async function main() {
  const cases = loadCases();
  if (!cases.length) {
    console.error("没有匹配的用例");
    process.exit(1);
  }
  const model = mockDir ? "mock" : await pickModel();
  if (!mockDir) {
    try {
      const ping = await fetch(`${gateway}/models`, { signal: AbortSignal.timeout(5000) });
      if (!ping.ok) throw new Error(`HTTP ${ping.status}`);
    } catch (e) {
      console.error(`网关不可用：${gateway}（${e.message}）\n可用 --mock 先验证脚本链路。`);
      process.exit(1);
    }
  }
  mkdirSync(outDir, { recursive: true });
  console.log(`验收开始：${cases.length} 个用例 · ${rounds} 轮上限 · ${mockDir ? "mock 模式" : `${gateway} / ${model}`}`);

  const records = [];
  for (const c of cases) {
    console.log(`\n▶ ${c.id} · ${c.title}`);
    records.push(await runCase(c, model));
  }

  const runAt = new Date().toISOString().replace("T", " ").slice(0, 19);
  const summary = summarize(records, {
    runAt,
    mode: mockDir ? "mock" : "live",
    mockDir,
    gateway,
    model,
    rounds,
  });
  const stamp = runAt.replace(/[: ]/g, "-");
  const jsonPath = explicitOut || path.join(outDir, `acceptance-${stamp}.json`);
  const mdPath = explicitOut.replace(/\.json$/, ".md") || path.join(outDir, `acceptance-${stamp}.md`);
  if (!explicitOut) mkdirSync(outDir, { recursive: true });
  else mkdirSync(path.dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(summary, null, 2), "utf8");
  writeFileSync(mdPath, toMarkdown(summary), "utf8");

  // P3 评测基线看板：每次运行落一份最新基线，并追加一行历史，便于画趋势 / 设门槛
  const round = (x) => (Number.isFinite(Number(x.avgRounds)) ? Number(Number(x.avgRounds).toFixed(2)) : null);
  const baseline = {
    runAt,
    mode: summary.mode,
    gateway: summary.gateway,
    model: summary.model,
    rounds,
    metrics: {
      firstPassRate: Number(summary.overall.firstPassRate.toFixed(4)),
      finalPassRate: Number((summary.overall.total ? summary.overall.finalPass / summary.overall.total : 0).toFixed(4)),
      avgRepairRounds: round(summary.overall),
      cppFirstPassRate: Number(summary.cpp.firstPassRate.toFixed(4)),
      h5FirstPassRate: Number(summary.h5.firstPassRate.toFixed(4)),
    },
    overall: summary.overall,
    cpp: summary.cpp,
    h5: summary.h5,
  };
  const baselinePath = path.join(outDir, "baseline.json");
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), "utf8");
  appendFileSync(path.join(outDir, "baseline-history.jsonl"), `${JSON.stringify(baseline)}\n`, "utf8");

  const o = summary.overall;
  console.log(
    `\n结果：首轮 ${o.firstPass}/${o.total}（${pct(o.firstPass, o.total)}）· 最终 ${o.finalPass}/${o.total} · 平均 ${o.avgRounds} 轮`,
  );
  console.log(`C++：首轮 ${summary.cpp.firstPass}/${summary.cpp.total}（${pct(summary.cpp.firstPass, summary.cpp.total)}）`);
  console.log(`H5 ：首轮 ${summary.h5.firstPass}/${summary.h5.total}（${pct(summary.h5.firstPass, summary.h5.total)}）`);
  console.log(`报告：${jsonPath}\n      ${mdPath}`);
  console.log(`基线：${baselinePath}`);
  const avg = baseline.metrics.avgRepairRounds;
  if (avg !== null && avg > 2) console.log(`⚠ 平均修复轮次 ${avg} > 2（P1 目标），需要继续降低返工`);

  if (o.finalPass < o.total) process.exit(1);
  if (minFirstPass > 0 && o.firstPassRate < minFirstPass) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
