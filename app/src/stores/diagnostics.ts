// P0-2 错误结构化（Structured Diagnostics）：把 g++ / ld 的整段 stderr 解析成
// 可分类、可去重、可指纹比对的诊断条目，再把「整段报错回传」升级为「定点修复指令」。
//
// 设计目标：
//   1. 平台能说清「哪一行、哪一类、缺什么」，而不是把 6KB stderr 原样丢给模型；
//   2. 同类错误给同一套修复规则（missing_header / link_symbol / syntax / type …）；
//   3. 失败指纹让「连续两轮同样错误」可被识别，逼模型换修复路径而不是复读。
// 纯函数，无 IPC / 无 Pinia，便于单测。

export type DiagSeverity = "fatal" | "error" | "warning" | "note";
export type DiagCategory =
  | "missing_header"
  | "missing_lib"
  | "link_symbol"
  | "syntax"
  | "type"
  | "undefined_ref"
  | "encoding"
  | "toolchain"
  | "env"
  | "unknown";

export interface StructuredDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: DiagSeverity;
  /** 归一化错误码（如 gcc-missing-header / ld-undefined-reference / syntax-expected-token） */
  code: string;
  category: DiagCategory;
  message: string;
  raw: string;
}

export interface RepairPromptOptions {
  language?: "cpp" | "html" | "python";
  /** 本轮失败指纹 */
  fingerprint?: string;
  /** 之前出现过的失败指纹（含本轮则触发「换路径」告警） */
  previousFingerprints?: string[];
  /** 最多列出的诊断条数（默认 6） */
  maxItems?: number;
}

const MAX_DIAGS = 40;

/** gcc / clang 单行诊断：path:line:col: error: message（兼容 Windows 盘符） */
const LOC_RE = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.*)$/;
/** MSVC 风格：path(line): error C2065: message */
const MSVC_RE = /^(.+?)\((\d+)\):\s*(fatal error|error|warning|note)\s*([A-Za-z]+\d+)?\s*:\s*(.*)$/;
const LINK_RE = /undefined reference to [`'"]([^'"`]+)[`'"]/i;
const LINK_PLAIN_RE = /undefined reference to (\S+)/i;
const CANNOT_FIND_LIB_RE = /cannot find -l([\w.+-]+)/i;
const NO_SUCH_HEADER_RE = /([\w./+-]+\.(?:h|hpp|hh|hxx)):\s*No such file or directory/i;
const HEADER_IN_ANGLE_RE = /<([^<>]+\.(?:h|hpp|hh|hxx))>/i;

function sevOf(raw: string): DiagSeverity {
  if (/fatal error/i.test(raw)) return "fatal";
  if (/\berror\b/i.test(raw)) return "error";
  if (/\bwarning\b/i.test(raw)) return "warning";
  return "note";
}

/** 错误信息 → 分类（顺序敏感：先判最具体的） */
export function classifyMessage(message: string, raw = message): DiagCategory {
  const text = `${message}\n${raw}`;
  if (/MISSING_(QT|OPENCV|FFMPEG)_ENV|ENV_MISSING|环境未配置/i.test(text)) return "env";
  if (/not recognized as an internal or external command|g\+\+(?:\.exe)?: not found|spawn .*ENOENT|CreateProcess failed|toolchain .*(missing|not found)/i.test(text))
    return "toolchain";
  if (CANNOT_FIND_LIB_RE.test(text)) return "missing_lib";
  if (NO_SUCH_HEADER_RE.test(text) || /No such file or directory/i.test(text)) return "missing_header";
  if (LINK_RE.test(text) || LINK_PLAIN_RE.test(text) || /ld returned \d+ exit status|multiple definition of/i.test(text))
    return "link_symbol";
  if (/converting to execution character set|illegal byte sequence|incomplete multibyte|mojibake|乱码/i.test(text))
    return "encoding";
  if (
    /expected ['"].*['"] (?:before|at end of input)|expected (?:primary-)?expression|stray ['"]|unterminated|invalid preprocessing directive|missing terminating|extra tokens at end/i.test(
      text,
    )
  )
    return "syntax";
  if (
    /no matching function|invalid conversion|cannot convert|does not name a type|incomplete type|no type named|ambiguous overload|candidate:/i.test(
      text,
    )
  )
    return "type";
  if (/was not declared in this scope|is not a member of|has not been declared|not declared in this scope/i.test(text))
    return "undefined_ref";
  if (/\berror\b|fatal error/i.test(text)) return "syntax";
  return "unknown";
}

function codeOf(category: DiagCategory): string {
  const map: Record<DiagCategory, string> = {
    missing_header: "gcc-missing-header",
    missing_lib: "ld-missing-lib",
    link_symbol: "ld-undefined-reference",
    syntax: "gcc-syntax",
    type: "gcc-type",
    undefined_ref: "gcc-undefined-identifier",
    encoding: "gcc-encoding",
    toolchain: "toolchain-unavailable",
    env: "platform-env-missing",
    unknown: "gcc-unknown",
  };
  return map[category];
}

/**
 * 解析编译器输出（g++ / ld / collect2）：
 * - 定位行 → 文件 / 行 / 列 / 严重级别 / 分类；
 * - 链接错误行（无行号）→ 单独成条；
 * - 去重 + 封顶，有 error 时丢弃 warning/note（模型只需要错误）。
 */
export function parseCompilerOutput(stderr: string, max = MAX_DIAGS): StructuredDiagnostic[] {
  const out: StructuredDiagnostic[] = [];
  const seen = new Set<string>();
  const push = (d: StructuredDiagnostic) => {
    const key = `${d.severity}|${d.file}|${d.line}|${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };

  for (const rawLine of String(stderr || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // 跳过「In file included from」和纯 caret 提示行
    if (/^In file included from|^\s*[|^~]+\s*$/.test(line)) continue;

    let m = line.match(LOC_RE);
    if (m) {
      const message = m[5].trim();
      const category = classifyMessage(message, line);
      push({
        file: m[1].replace(/\\/g, "/"),
        line: Number(m[2]) || 0,
        column: Number(m[3]) || 0,
        severity: sevOf(m[4]),
        code: codeOf(category),
        category,
        message,
        raw: line,
      });
      continue;
    }
    m = line.match(MSVC_RE);
    if (m) {
      const message = m[5].trim();
      const category = classifyMessage(message, line);
      push({
        file: m[1].replace(/\\/g, "/"),
        line: Number(m[2]) || 0,
        column: 0,
        severity: sevOf(m[3]),
        code: (m[4] || codeOf(category)).toLowerCase(),
        category,
        message,
        raw: line,
      });
      continue;
    }

    // 无行号的链接 / 工具链错误
    const link = line.match(LINK_RE) ?? line.match(LINK_PLAIN_RE);
    if (link) {
      const category = "link_symbol";
      push({
        file: "",
        line: 0,
        column: 0,
        severity: "error",
        code: codeOf(category),
        category,
        message: `undefined reference to ${link[1].replace(/[`'"]$/, "")}`,
        raw: line,
      });
      continue;
    }
    if (CANNOT_FIND_LIB_RE.test(line)) {
      const category = "missing_lib";
      push({
        file: "",
        line: 0,
        column: 0,
        severity: "error",
        code: codeOf(category),
        category,
        message: line.replace(/^.*?cannot find/i, "cannot find"),
        raw: line,
      });
      continue;
    }
    if (/^(g\+\+(?:\.exe)?|collect2(?:\.exe)?|ld(?:\.exe)?):\s*(error|fatal)/i.test(line)) {
      const category = classifyMessage(line, line);
      push({
        file: "",
        line: 0,
        column: 0,
        severity: sevOf(line),
        code: codeOf(category),
        category,
        message: line,
        raw: line,
      });
    }
  }

  const hasError = out.some((d) => d.severity === "error" || d.severity === "fatal");
  const filtered = hasError ? out.filter((d) => d.severity === "error" || d.severity === "fatal") : out;
  // 链接汇总行（ld returned 1 exit status）信息量最低：保留但排到最后
  filtered.sort((a, b) => score(b) - score(a));
  return filtered.slice(0, max);
}

function score(d: StructuredDiagnostic): number {
  if (/ld returned/i.test(d.message)) return 0;
  if (d.category === "missing_header") return 10;
  if (d.category === "undefined_ref") return 9;
  if (d.category === "syntax") return 8;
  if (d.category === "type") return 7;
  if (d.category === "link_symbol") return 6;
  return 5;
}

function baseName(file: string): string {
  return file.split("/").pop() || file;
}

/**
 * LSP Diagnostic（vscode-languageserver 形状：{ uri, range:{start,end}, severity, message, source, code }）
 * → StructuredDiagnostic。LSP 位置 0-based，转写为与编译器解析口径一致的 1-based。
 * 用于「内建 LSP Server」提供的语义诊断接入问题面板 / 修复链路（与 gcc stderr 管线并列）。
 */
export function lspDiagnosticsToStructured(
  diags: Array<Record<string, unknown>>,
  root: string,
): StructuredDiagnostic[] {
  const out: StructuredDiagnostic[] = [];
  for (const d of diags) {
    const range = (d.range ?? {}) as {
      start?: { line?: number; character?: number };
      end?: { line?: number; character?: number };
    };
    const sevNum = Number(d.severity ?? 1);
    const severity: DiagSeverity = sevNum === 1 ? "error" : sevNum === 2 ? "warning" : "note";
    const message = String(d.message ?? "");
    const code =
      typeof d.code === "string"
        ? d.code
        : typeof d.code === "number"
          ? `lsp-${d.code}`
          : "lsp-semantic";
    const uri = String(d.uri ?? "");
    const rel = uri
      .replace(/^file:\/\//, "")
      .replace(/^\/+/, "")
      .split(/[?#]/)[0];
    out.push({
      file: rel,
      line: (Number(range?.start?.line ?? 0)) + 1,
      column: (Number(range?.start?.character ?? 0)) + 1,
      severity,
      code,
      category: "unknown",
      message,
      raw: JSON.stringify(d),
    });
  }
  return out;
}

/** 单条诊断 → 给人看的短句 */
export function describeDiagnostic(d: StructuredDiagnostic): string {
  const loc = d.file ? `${baseName(d.file)}${d.line ? `:${d.line}` : ""}` : "链接阶段";
  return `[${d.category}] ${loc} ${d.message}`;
}

/**
 * 失败指纹：分类 + 文件 + 归一化消息（去掉行列号与数字），
 * 用于识别「连续两轮同一个错误」而不受代码行号漂移影响。
 */
export function failureFingerprint(diags: StructuredDiagnostic[]): string {
  if (!diags.length) return "unknown";
  const norm = (s: string) =>
    s
      .replace(/\d+/g, "#")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
  const parts = diags
    .slice(0, 3)
    .map((d) => `${d.category}:${baseName(d.file)}:${norm(d.message)}`)
    .sort();
  return parts.join(" | ");
}

const CATEGORY_RULE: Record<DiagCategory, string> = {
  missing_header:
    "缺头文件：只在文件顶部补对应 #include，不要改业务逻辑；若该头文件属于第三方库，改用标准库 / Win32 等价实现。",
  missing_lib:
    "缺链接库：当前环境不提供该库，删除对 -l 库的依赖，改用标准库或 Win32 API 实现同等功能。",
  link_symbol:
    "链接符号缺失：检查是否漏写函数定义、main/WinMain 签名是否正确、是否引用了不存在的库函数；不要靠改 include 掩盖。",
  syntax:
    "语法错误：按报错行补齐分号 / 大括号 / 引号，检查上一行是否漏闭合；不要重写无关代码。",
  type:
    "类型错误：对齐函数签名与实参类型（const、引用、命名空间），显式转换前先确认语义，不要用 C 风格强转蒙混。",
  undefined_ref:
    "标识符未声明：补充声明 / #include，或修正拼写与作用域（std::、成员访问）。",
  encoding:
    "编码错误：源码必须是 UTF-8；删除不可见字符 / 全角符号，运算符一律使用 ASCII（+ - * /）。",
  toolchain:
    "工具链不可用：这不是代码问题。停止改代码，提示用户检查 MinGW / g++ 安装与 PATH。",
  env:
    "环境缺失：这不是代码问题。提示用户先在设置里配置对应环境，或选择降级方案。",
  unknown:
    "未分类错误：只围绕报错行做最小修改，不要大范围重构。",
};

/**
 * 诊断 → 定点修复 Prompt。
 * 输出控制在一屏内：Top N 诊断 + 涉及的分类规则 + 重复失败告警。
 */
export function buildRepairPrompt(
  diags: StructuredDiagnostic[],
  opts: RepairPromptOptions = {},
): string {
  if (!diags.length) return "";
  const maxItems = Math.max(1, Math.min(12, opts.maxItems ?? 6));
  const items = diags.slice(0, maxItems);
  const cats = [...new Set(items.map((d) => d.category))];
  const fingerprint = opts.fingerprint ?? failureFingerprint(diags);
  const repeated = (opts.previousFingerprints ?? []).includes(fingerprint);
  const lines = [
    `【结构化诊断（平台已解析 ${diags.length} 条，分类：${cats.join(" / ")}）】`,
    ...items.map((d, i) => `${i + 1}. ${describeDiagnostic(d)}`),
    "",
    "【定点修复规则】",
    ...cats.map((c) => `- ${CATEGORY_RULE[c]}`),
    "",
    `【失败指纹】${fingerprint}`,
  ];
  if (repeated) {
    lines.push(
      "【重复失败告警】本轮失败指纹与上一轮相同：上一次的修法已被证伪，必须换一种修复路径（例如换实现方式 / 补全缺失定义），禁止原样再交一次。",
    );
  }
  lines.push("只修复上述诊断点，保持其余已通过部分不变。");
  lines.push(
    "【输出格式 · 必须遵守】平台按「完整文件」落盘并编译，因此**必须输出完整代码块**" +
      "（一个 ```cpp / ```html 代码块，包含全部 include / 函数定义 / main() / 收尾标签），" +
      "禁止只输出 SEARCH/REPLACE 补丁块或改动片段——" +
      "只贴改动会被抓取端判为「代码不完整」并打回重来，等于白跑一轮。",
  );
  return lines.join("\n");
}

/** 日志用短摘要：分类计数 + 首个诊断 */
export function summarizeDiagnostics(diags: StructuredDiagnostic[]): string {
  if (!diags.length) return "未解析到结构化错误";
  const counts = new Map<DiagCategory, number>();
  for (const d of diags) counts.set(d.category, (counts.get(d.category) ?? 0) + 1);
  const catText = [...counts.entries()].map(([c, n]) => `${c} ×${n}`).join("，");
  const first = diags[0];
  return `${diags.length} 条错误（${catText}）；首个：${describeDiagnostic(first)}`;
}
