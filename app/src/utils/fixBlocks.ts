// 自举修复补丁解析：从副大脑返回的 Markdown 里提取「文件名 + 完整新内容」代码块。
// 纯函数，无 IPC / DOM 依赖，便于真值表单测。

/** 一个可应用的补丁：相对源码根的规范化路径 + 完整新内容 + 语言标记 */
export interface FixBlock {
  path: string;
  content: string;
  lang: string;
}

/** 支持的语言围栏（rust / ts 为主，容忍常见别名） */
const LANG_ALIAS: Record<string, string> = {
  rust: "rust",
  rs: "rust",
  ts: "ts",
  typescript: "ts",
  js: "ts",
  javascript: "ts",
};

/**
 * 规范化补丁路径：反斜杠转正斜杠、去首尾空白与 `./` 前缀。
 * 拒绝绝对路径（以 / 开头或含盘符冒号）与任何 `..` 越界分量；非法返回 null。
 * 与后端 bootstrap.rs::resolve_inside 的安全基线保持一致（前端先拦一道）。
 */
export function normalizePatchPath(raw: string): string | null {
  let p = raw.trim().replace(/\\/g, "/");
  if (p === "") return null;
  if (p.startsWith("/") || p.includes(":")) return null;
  while (p.startsWith("./")) p = p.slice(2);
  if (p === "" || p.endsWith("/")) return null;
  const parts = p.split("/");
  if (parts.some((c) => c === "" || c === "." || c === "..")) return null;
  return parts.join("/");
}

/** 从围栏信息串或代码首行注释里抽出文件名标注 */
function extractFilename(info: string, bodyLines: string[]): { path: string | null; stripped: boolean } {
  // 1) 围栏信息串：```rust src-tauri/src/foo.rs 或 ```ts filename=...
  const infoMatch = info.match(/(?:filename|file|path)\s*=\s*([^\s]+)/i);
  if (infoMatch) return { path: infoMatch[1], stripped: false };
  const infoPath = info.trim().split(/\s+/).find((t) => /[./\\]/.test(t) && !t.includes("="));
  if (infoPath) return { path: infoPath, stripped: false };
  // 2) 代码首行注释：// filename=... 或 // file=... 或 # filename=...
  const first = bodyLines[0] ?? "";
  const lineMatch = first.match(/^\s*(?:\/\/|#)\s*(?:filename|file|path)\s*=\s*(.+?)\s*$/i);
  if (lineMatch) return { path: lineMatch[1], stripped: true };
  return { path: null, stripped: false };
}

/**
 * 解析 Markdown 中的修复代码块。
 * - 只认 rust/ts（含别名）围栏；其它语言（如日志、bash）忽略。
 * - 文件名取自围栏信息串或首行 `// filename=` 注释；首行注释会从写入内容里剥离。
 * - 路径非法（绝对/越界/无文件名）的块跳过。
 * - 同一路径多次出现时后者覆盖前者（模型常先给片段再给完整版）。
 */
export function parseFixBlocks(text: string): FixBlock[] {
  const lines = text.split(/\r?\n/);
  const byPath = new Map<string, FixBlock>();
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(/^\s*```+\s*([^\s`]*)\s*(.*)$/);
    if (!open) {
      i++;
      continue;
    }
    const rawLang = (open[1] || "").toLowerCase();
    const info = open[2] || "";
    const lang = LANG_ALIAS[rawLang];
    // 收集到闭合围栏
    const body: string[] = [];
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (/^\s*```+\s*$/.test(lines[j])) {
        closed = true;
        break;
      }
      body.push(lines[j]);
      j++;
    }
    if (!closed) break; // 未闭合：丢弃余下内容
    i = j + 1;
    if (!lang) continue; // 非 rust/ts 围栏忽略
    const { path: rawPath, stripped } = extractFilename(info, body);
    if (!rawPath) continue;
    const path = normalizePatchPath(rawPath);
    if (!path) continue;
    const contentLines = stripped ? body.slice(1) : body;
    // 去掉首尾空行，保留内部缩进；末尾补一个换行符合源码习惯
    const content = contentLines.join("\n").replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
    byPath.set(path, { path, content, lang });
  }
  return [...byPath.values()];
}