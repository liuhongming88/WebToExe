// P1-1 代码结构理解（Code Index）：把源码解析成「函数 / 类 / 全局变量 / 头文件 /
// HTML 节点 id / 事件监听」的符号表，供编译失败时给模型补上「这一行属于谁、相关符号在哪」。
//
// 定位：纯函数、无 IPC / 无 Pinia。它是 Agent Loop 的「观察」能力，不替代编译器，
// 只在结构化诊断之外提供一层静态上下文，减少模型对整份源码的盲猜。
import type { StructuredDiagnostic } from "./diagnostics";

export type IndexedLanguage = "cpp" | "html";
export type SymbolKind =
  | "function"
  | "class"
  | "struct"
  | "global"
  | "include"
  | "id"
  | "listener";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** 1 基起始行 */
  line: number;
  /** 1 基结束行（声明/单行符号等于 line） */
  endLine: number;
  /** 签名 / 选择器 / 监听目标等补充信息 */
  detail: string;
}

export interface CodeIndex {
  language: IndexedLanguage;
  symbols: CodeSymbol[];
  includes: string[];
  functions: CodeSymbol[];
  classes: CodeSymbol[];
  globals: CodeSymbol[];
  ids: CodeSymbol[];
  listeners: CodeSymbol[];
}

// ---------- 预处理：抹掉注释与字符串，避免花括号 / 括号被误判 ----------

/** 把注释与字符串内容替换为空格，保留换行与代码骨架（不改变行号） */
function sanitize(code: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  let quote = "";
  for (const rawLine of String(code ?? "").split(/\r?\n/)) {
    let s = "";
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if (inBlock) {
        if (ch === "*" && next === "/") {
          inBlock = false;
          i++;
          s += "  ";
          continue;
        }
        s += " ";
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          s += "  ";
          i++;
          continue;
        }
        if (ch === quote) {
          quote = "";
          s += " ";
          continue;
        }
        s += " ";
        continue;
      }
      if (ch === "/" && next === "/") {
        s += " ".repeat(rawLine.length - i);
        break;
      }
      if (ch === "/" && next === "*") {
        inBlock = true;
        i++;
        s += "  ";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        s += " ";
        continue;
      }
      s += ch;
    }
    // 单行字符串不跨行（C++ 与 HTML 内联脚本的常规写法），行尾强制复位
    quote = "";
    out.push(s);
  }
  return out;
}

function braceDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === "{") d++;
    else if (ch === "}") d--;
  }
  return d;
}

/** 每行起始处的大括号深度 */
function depthBeforeOf(lines: string[]): number[] {
  const depths: number[] = [];
  let d = 0;
  for (const line of lines) {
    depths.push(d);
    d += braceDelta(line);
  }
  return depths;
}

/** 从 startIdx 向下找代码块结束行（花括号配平；纯声明则在分号处结束） */
function blockEnd(lines: string[], startIdx: number, depth: number): number {
  let d = depth;
  let opened = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (!opened) {
      if (line.includes("{")) opened = true;
      else if (line.includes(";")) return i + 1;
    }
    d += braceDelta(line);
    if (opened && d <= depth) return i + 1;
  }
  return opened ? lines.length : startIdx + 1;
}

// ---------- C++ 索引 ----------

const CONTROL_WORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "new",
  "delete",
  "throw",
  "case",
  "assert",
  "static_assert",
  "alignof",
  "decltype",
]);

const FUNC_RE =
  /^(.*?)(~?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*\(([^;{}]*)\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:->[^{;]+)?\s*(?:\{|;)?\s*$/;

interface LogicalLine {
  text: string;
  from: number;
  to: number;
}

/** 合并跨行函数签名（括号未配平且没有 ; / { 时继续吃下一行） */
function logicalLines(lines: string[]): LogicalLine[] {
  const out: LogicalLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    let text = lines[i];
    let j = i;
    let depth = parenDelta(text);
    while (depth > 0 && j + 1 < lines.length && j - i < 8 && !/[;{]/.test(text)) {
      j++;
      text += ` ${lines[j]}`;
      depth += parenDelta(lines[j]);
    }
    out.push({ text: text.replace(/\s+/g, " ").trim(), from: i, to: j });
    i = j;
  }
  return out;
}

function parenDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === "(") d++;
    else if (ch === ")") d--;
  }
  return d;
}

function indexCppSource(code: string, lines: string[], depths: number[]): CodeIndex {
  const includes: string[] = [];
  const includeSymbols: CodeSymbol[] = [];
  const functions: CodeSymbol[] = [];
  const classes: CodeSymbol[] = [];
  const globals: CodeSymbol[] = [];

  const rawLines = String(code ?? "").split(/\r?\n/);

  // 头文件
  for (let i = 0; i < rawLines.length; i++) {
    const m = rawLines[i].match(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/);
    if (!m) continue;
    includes.push(m[1]);
    includeSymbols.push({
      name: m[1],
      kind: "include",
      line: i + 1,
      endLine: i + 1,
      detail: `#include ${m[1]}`,
    });
  }

  // 类 / 结构体
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (!text || /^enum\s+class\b/.test(text) || /^typedef\b/.test(text)) continue;
    const m = text.match(/^(?:template\s*<[^>]*>\s*)?(class|struct)\s+([A-Za-z_]\w*)\b/);
    if (!m) continue;
    const kind: SymbolKind = m[1] === "class" ? "class" : "struct";
    // 前置声明（class Foo;）不展开块
    const forward = /;\s*$/.test(text) && !text.includes("{");
    classes.push({
      name: m[2],
      kind,
      line: i + 1,
      endLine: forward ? i + 1 : blockEnd(lines, i, depths[i]),
      detail: text.slice(0, 120),
    });
  }

  // 函数（含类内方法 / 构造函数 / 析构函数）
  const logical = logicalLines(lines);
  const seenFn = new Set<string>();
  for (const ll of logical) {
    const text = ll.text;
    if (!text || text.startsWith("#") || text.startsWith("//")) continue;
    if (/^(typedef|using|namespace|template\s*<[^>]*>\s*class|class|struct|enum)\b/.test(text)) continue;
    const m = text.match(FUNC_RE);
    if (!m) continue;
    const prefix = m[1].trim();
    const name = m[2];
    const bare = name.includes("::") ? name.split("::").pop()! : name;
    if (CONTROL_WORDS.has(bare) || CONTROL_WORDS.has(name)) continue;
    if (/\b(return|new|delete|throw|case|else)\b/.test(prefix)) continue;
    if (prefix.includes("=")) continue; // 赋值 / 函数指针变量
    // 成员调用 / 指针调用（c.reset(); p->run();）不是函数定义
    if (prefix.includes(".") || prefix.includes("->")) continue;
    // 无返回类型：只接受类内构造/析构（深度 > 0），排除顶层调用语句
    if (!prefix && depths[ll.from] <= 0) continue;
    // 声明行没有 { 也没有 ; 的（如宏调用）跳过
    if (!/[;{]/.test(text)) continue;
    const key = `${name}@${ll.from + 1}`;
    if (seenFn.has(key)) continue;
    seenFn.add(key);
    functions.push({
      name,
      kind: "function",
      line: ll.from + 1,
      endLine: blockEnd(lines, ll.from, depths[ll.from]),
      detail: text.slice(0, 160),
    });
  }

  // 全局变量（顶层且不是函数声明）
  const GLOBAL_RE =
    /^(?:(?:static|extern|const|constexpr|volatile|unsigned|signed|long|short|inline)\s+)*([A-Za-z_][\w:<>,\s\*&]*?)\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:=|;)/;
  for (let i = 0; i < lines.length; i++) {
    if (depths[i] !== 0) continue;
    const text = lines[i].trim();
    if (!text || text.startsWith("#")) continue;
    if (/^(typedef|using|namespace|class|struct|enum|template|extern\s+"C")\b/.test(text)) continue;
    const beforeParen = text.split("(")[0];
    const m = beforeParen.match(GLOBAL_RE);
    if (!m) continue;
    const name = m[2];
    if (CONTROL_WORDS.has(name)) continue;
    if (functions.some((f) => f.name === name) || classes.some((c) => c.name === name)) continue;
    globals.push({ name, kind: "global", line: i + 1, endLine: i + 1, detail: text.slice(0, 120) });
  }

  const includeSymbols: CodeSymbol[] = includes.map((h, i) => ({
    name: h,
    kind: "include",
    line: i + 1,
    endLine: i + 1,
    detail: `#include ${h}`,
  }));

  return {
    language: "cpp",
    symbols: [...includeSymbols, ...classes, ...functions, ...globals],
    includes,
    functions,
    classes,
    globals,
    ids: [],
    listeners: [],
  };
}

// ---------- HTML / H5 索引 ----------

function indexHtmlSource(code: string, lines: string[], depths: number[]): CodeIndex {
  const source = String(code ?? "");
  const ids: CodeSymbol[] = [];
  const functions: CodeSymbol[] = [];
  const listeners: CodeSymbol[] = [];
  const seen = new Set<string>();

  const lineOf = (index: number): number => {
    let n = 1;
    for (let i = 0; i < index && i < source.length; i++) if (source[i] === "\n") n++;
    return n;
  };

  // 节点 id
  const idRe = /\bid\s*=\s*["']([^"']+)["']/g;
  for (let m = idRe.exec(source); m; m = idRe.exec(source)) {
    const line = lineOf(m.index);
    const key = `id:${m[1]}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push({ name: m[1], kind: "id", line, endLine: line, detail: `id="${m[1]}"` });
  }

  // 函数声明（function / 箭头函数 / 函数表达式）
  const fns: RegExp[] = [
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g,
  ];
  for (const re of fns) {
    for (let m = re.exec(source); m; m = re.exec(source)) {
      const line = lineOf(m.index);
      const key = `fn:${m[1]}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const idx = line - 1;
      functions.push({
        name: m[1],
        kind: "function",
        line,
        endLine: blockEnd(lines, idx, depths[idx] ?? 0),
        detail: source.slice(m.index, m.index + 80).split("\n")[0].trim(),
      });
    }
  }

  // 事件监听：addEventListener("click") 与内联 onclick=""
  const addRe = /addEventListener\s*\(\s*["']([^"']+)["']/g;
  for (let m = addRe.exec(source); m; m = addRe.exec(source)) {
    const line = lineOf(m.index);
    const key = `listen:${m[1]}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    listeners.push({
      name: m[1],
      kind: "listener",
      line,
      endLine: line,
      detail: selectorOnLine(source, line) || `addEventListener("${m[1]}")`,
    });
  }
  const inlineRe = /\bon(click|input|change|submit|keydown|keyup|mousemove|mouseover|load|domcontentloaded|touchstart|touchend)\s*=\s*["']/gi;
  for (let m = inlineRe.exec(source); m; m = inlineRe.exec(source)) {
    const line = lineOf(m.index);
    const event = m[1].toLowerCase();
    const key = `inline:${event}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    listeners.push({
      name: event,
      kind: "listener",
      line,
      endLine: line,
      detail: `内联 on${event}`,
    });
  }

  return {
    language: "html",
    symbols: [...ids, ...functions, ...listeners],
    includes: [],
    functions,
    classes: [],
    globals: [],
    ids,
    listeners,
  };
}

/** 从某一行里提取 DOM 选择器（id / querySelector），用于定位监听目标 */
function selectorOnLine(source: string, line: number): string {
  const text = source.split(/\r?\n/)[line - 1] ?? "";
  const byId = text.match(/getElementById\s*\(\s*["']([^"']+)["']/);
  if (byId) return `#${byId[1]}`;
  const q = text.match(/querySelector(?:All)?\s*\(\s*["']([^"']+)["']/);
  if (q) return q[1];
  const inline = text.match(/\bid\s*=\s*["']([^"']+)["']/);
  if (inline) return `#${inline[1]}`;
  return "";
}

// ---------- 对外 API ----------

export function indexCpp(code: string): CodeIndex {
  const lines = sanitize(code);
  return indexCppSource(code, lines, depthBeforeOf(lines));
}

export function indexHtml(code: string): CodeIndex {
  const lines = sanitize(code);
  return indexHtmlSource(code, lines, depthBeforeOf(lines));
}

/** 按语言自动选择索引器 */
export function indexCode(code: string, language: IndexedLanguage): CodeIndex {
  return language === "html" ? indexHtml(code) : indexCpp(code);
}

/** 精确 → 忽略大小写 → 模糊包含，返回最匹配的符号 */
export function findSymbol(index: CodeIndex, name: string): CodeSymbol | null {
  const target = String(name ?? "").trim();
  if (!target) return null;
  const all = index.symbols.filter((s) => s.kind !== "include");
  return (
    all.find((s) => s.name === target) ??
    all.find((s) => s.name.toLowerCase() === target.toLowerCase()) ??
    all.find((s) => s.name.includes(target) || target.includes(s.name)) ??
    null
  );
}

function rank(kind: SymbolKind): number {
  switch (kind) {
    case "function":
      return 4;
    case "class":
    case "struct":
      return 3;
    case "global":
    case "id":
      return 2;
    case "listener":
      return 1;
    default:
      return 0;
  }
}

/** 定位某一行所属的最内层符号；无包含关系时回退到最近的函数 */
export function symbolAtLine(index: CodeIndex, line: number): CodeSymbol | null {
  if (!line || line < 1) return null;
  const containing = index.symbols.filter(
    (s) => s.kind !== "include" && s.line <= line && s.endLine >= line,
  );
  if (containing.length) {
    containing.sort((a, b) => rank(b.kind) - rank(a.kind) || b.line - a.line);
    return containing[0];
  }
  const prev = index.functions
    .filter((f) => f.line <= line)
    .sort((a, b) => b.line - a.line);
  return prev[0] ?? null;
}

/** 从诊断消息里抠出涉及的标识符（undefined reference / not declared / no member …） */
export function extractSymbolName(message: string): string {
  const text = String(message ?? "");
  const patterns: RegExp[] = [
    /undefined reference to [`'"]([^'"`]+)[`'"]/i,
    /(?:use of )?undeclared identifier [`'"]([A-Za-z_]\w*)[`'"]/i,
    // 带作用域 / 调用的形式：'Foo::bar()' was not declared in this scope
    /[`'"]?([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*(?:\([^)]*\))?)[`'"]?\s+(?:was not declared|is not a member)/i,
    /[`'"]?([A-Za-z_]\w*)[`'"]? was not declared in this scope/i,
    /no member named [`'"]([A-Za-z_]\w*)[`'"]/i,
    /[`'"]([A-Za-z_]\w*)[`'"] is not a member of/i,
    /cannot find -l([\w.+-]+)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const raw = m[1];
    // 链接符号常是 Foo::bar()，取最后一段便于在索引里找
    const bare = raw.replace(/\(.*$/, "").split("::").pop() ?? raw;
    if (bare) return bare;
  }
  return "";
}

export interface SymbolBlockOptions {
  /** 报错行（从诊断里取） */
  line?: number;
  diagnostics?: StructuredDiagnostic[];
  /** 最多列出的相关符号数（默认 6） */
  maxSymbols?: number;
  /** 最多列出的核对提示数（默认 5） */
  maxHints?: number;
}

/**
 * 生成给模型的「符号上下文」文本块：
 *   ① 报错行属于哪个函数 / 类；② 文件里还有哪些函数；③ 诊断涉及的标识符是否已定义。
 * 无任何可用信息时返回空串（调用方不要拼空块）。
 */
export function buildSymbolBlock(index: CodeIndex, opts: SymbolBlockOptions = {}): string {
  const maxSymbols = Math.max(1, Math.min(20, opts.maxSymbols ?? 6));
  const maxHints = Math.max(1, Math.min(12, opts.maxHints ?? 5));
  const lines: string[] = [];

  const at = opts.line ? symbolAtLine(index, opts.line) : null;
  if (at) {
    lines.push(
      `- 报错行 ${opts.line} 属于：${at.kind === "function" ? "函数" : at.kind === "class" || at.kind === "struct" ? "类型" : "符号"} ${at.name}（第 ${at.line}-${at.endLine} 行）`,
    );
  }

  // 包住报错行的类（比所在函数更大的作用域）
  const cls = opts.line
    ? index.classes
        .filter((c) => c.line <= opts.line! && c.endLine >= opts.line!)
        .sort((a, b) => b.line - a.line)[0]
    : null;
  if (cls && cls.name !== at?.name) {
    lines.push(`- 所在类型：${cls.name}（第 ${cls.line}-${cls.endLine} 行）`);
  }

  const others = opts.line
    ? index.functions.filter((f) => f.name !== at?.name).slice(0, maxSymbols)
    : [];
  if (others.length) {
    lines.push(
      `- 文件内其它函数：${others.map((f) => `${f.name}(第 ${f.line} 行)`).join("、")}`,
    );
  }

  const hints: string[] = [];
  for (const d of opts.diagnostics ?? []) {
    if (hints.length >= maxHints) break;
    if (d.category === "missing_header") {
      const h = d.message.match(/([\w./+-]+\.(?:h|hpp|hh|hxx))/i)?.[1];
      if (h && !index.includes.includes(h)) {
        hints.push(`- 头文件 ${h}：当前文件未 include，需要补 #include <${h}> 或改用已包含的头`);
      }
      continue;
    }
    if (!["undefined_ref", "link_symbol", "type", "missing_lib"].includes(d.category)) continue;
    const name = extractSymbolName(d.message);
    if (!name) continue;
    const hit = findSymbol(index, name);
    if (hit) {
      hints.push(
        `- 标识符 ${name}：本文件第 ${hit.line} 行有同名${hit.kind === "function" ? "函数" : "符号"}定义；报「未声明」通常是漏 include / 命名空间 / 声明顺序问题`,
      );
    } else {
      hints.push(
        `- 标识符 ${name}：本文件未找到定义；请确认拼写、是否在其它源文件、是否漏了声明或 #include`,
      );
    }
  }
  if (hints.length) lines.push(...hints);

  if (!lines.length) return "";
  return ["【符号上下文（平台静态索引，不是报错原文）】", ...lines].join("\n");
}
