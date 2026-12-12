// 只读探针命令（probe_command）的解析与白名单校验 —— 纯函数，可单测。
//
// 为什么需要它：
//   分析车道过去只能用 list_dir / read_file / grep，拿不到「真实计数」（文件行数、源码份数、
//   测试通过数），模型只能凭记忆估，于是出现「298 行报成 305、48 个测试报成 27」这类错。
//   本模块把「能跑但只读」的最小命令集放给模型，让数字由命令产出。
//
// 安全边界（2026-12-12 代码审查 P0-1 修正）：
//   后端 multiend.rs 对 .cmd/.bat 走 `cmd.exe /C <resolved> <args>`（参数裸拼），
//   对 .exe 走 `Command::new`（argv 直传，无 shell 解释）。因此：
//     1) 白名单只允许 .exe 可执行（rg / findstr / where / git）；
//     2) 任何 .cmd/.bat/.ps1/.com 及 npm/npx/yarn/pnpm/corepack 等垫片名一律拒绝——
//        npm 解析到 npm.cmd → cmd.exe /C → 参数里的 `|` 会被当管道（已复现注入链）；
//     3) 引号外的 `| & ; < > ^` 视为「管道/重定向意图」拒绝；引号内允许（exe argv 安全，
//        且 rg 的 pattern 常含 `|` 交替、findstr 的 pattern 常含 `^`）；
//     4) 任何位置禁 `\r\n`、反引号、`$(`（命令替换/换行注入）。

export interface ProbeCommand {
  /** 可执行文件名（不含路径与 .exe） */
  file: string;
  /** 已切好的参数（不需要再做引号处理） */
  args: string[];
}

export type ProbeParseResult =
  | { ok: true; cmd: ProbeCommand }
  | { ok: false; reason: string };

/** 命令行总长上限：只读探针不需要长命令，超长直接拒，避免把整段脚本塞进来 */
const MAX_COMMAND_CHARS = 500;

/** 引号外的 shell 元字符：出现即视为「管道/重定向/串联意图」→ 拒绝（我们不走 shell） */
const PIPE_META = /[|&;<>^]/;

/** 任何位置都禁止的控制/命令替换字符（换行注入、`$( )`、反引号） */
const ALWAYS_BAN = /[\r\n\u0000]|`|\$\(/;

/** 垫片名：解析到 PATH 里通常是 .cmd/.bat，会走 cmd.exe /C（参数裸拼 → 注入） */
const SHIM_NAMES = new Set([
  "npm", "npx", "yarn", "pnpm", "corepack", "cmd", "powershell", "pwsh", "bash", "sh",
]);

/** 垫片/脚本扩展名：直接拒绝 */
const SHIM_EXT_RE = /\.(cmd|bat|ps1|com|vbs|js|mjs|sh)$/i;

/** 允许的可执行文件（展示用，也是白名单的唯一事实来源）。必须是 .exe！ */
export const PROBE_BINARIES = ["rg", "findstr", "where", "git"] as const;

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "shortlog",
  "describe",
  "cat-file",
  "count-objects",
  "for-each-ref",
  "diff-tree",
  "diff-index",
  "diff-files",
  // 注意：grep / config 已移除——
  //   git grep 支持 --open-files-in-pager / --ext-diff，可拉起外部进程（P1-5）；
  //   git config 可写（--global/--add/--unset/--edit），非严格只读（P2-9）。
  //   计数用 rg -c / git ls-files 已足够。
]);

/** git 里会改变执行环境、写文件或拉起外部程序的参数 */
const GIT_DENY_FLAG = /^(-c$|-c.+|-C$|-C.+|--exec-path(=|$)|--upload-pack(=|$)|--git-dir(=|$)|--work-tree(=|$)|--output(=|$)|--open-files-in-pager(=|$)|--ext-diff(=|$)|--no-ext-diff$|--file(=|$)|--paginate$)/;

/** rg 里能执行外部程序 / 解压执行 / 换调用程序的参数 */
const RG_DENY_FLAG = /^(--pre(=|$)|--pre-glob(=|$)|--search-zip$|-z$|--hostname-bin(=|$))/;

/**
 * 把命令字符串切成 argv：支持双引号/单引号包裹含空格参数；
 * 引号外出现管道/重定向类元字符一律拒绝（引号内允许：exe argv 直传是安全的）。
 */
export function splitProbeArgs(input: string): { ok: true; tokens: string[] } | { ok: false; reason: string } {
  // 整串预检（P2-9）：任何位置禁控制字符、反引号、`$(` 命令替换。
  // 原实现是逐字符 `ALWAYS_BAN.test(ch)`——`\$\(` 是双字符模式，单字符 `$`/`(` 都测不到，
  // 于是 `$(cmd)` 永远漏过这道防线。改成对整串 exec 一次，严格覆盖所有模式。
  const banHit = ALWAYS_BAN.exec(input);
  if (banHit) {
    const hit = banHit[0];
    const label = hit === "\n" ? "换行" : hit === "\r" ? "回车" : hit === "\u0000" ? "NUL" : hit;
    return { ok: false, reason: `含有禁止字符「${label}」` };
  }
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (PIPE_META.test(ch)) {
      return {
        ok: false,
        reason: `引号外出现「${ch}」：只读探针只接受单条命令，不支持管道 / 重定向 / 串联`,
      };
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return { ok: false, reason: "引号未闭合" };
  if (cur) tokens.push(cur);
  return { ok: true, tokens };
}

/** 取可执行文件名：去目录、去扩展名、小写 */
export function probeBinaryName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|com|vbs|js|mjs|sh)$/, "");
}

/** 校验单个二进制的参数；返回拒绝原因，通过返回 null */
function checkArgs(file: string, args: string[]): string | null {
  if (file === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub) return "git 需要只读子命令，如 `git status --short`、`git ls-files`";
    if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
      return `git 子命令「${sub}」不在只读白名单内（允许：status/log/diff/show/ls-files/rev-parse/blame 等；grep/config 已禁用）`;
    }
    for (const a of args) {
      if (a === sub) continue;
      if (GIT_DENY_FLAG.test(a)) return `git 参数「${a}」会改变执行环境、写文件或拉起外部程序，已拒绝`;
    }
    return null;
  }
  if (file === "rg") {
    for (const a of args) {
      if (RG_DENY_FLAG.test(a)) return `rg 参数「${a}」可执行外部程序或解压执行，已拒绝`;
    }
    return null;
  }
  if (file === "findstr" || file === "where") return null;
  return `「${file}」不在只读探针白名单内`;
}

/**
 * 解析并校验一条只读探针命令。
 * 用法示例（都会通过）：
 *   rg --files src                  → 列文件，stdoutLines 即文件数
 *   rg -c "export function" src     → 每个命中文件计数（pattern 里可含 `|` 交替）
 *   findstr /R /N "^" src/main.rs   → 打印行号，stdoutLines 即行数（`^` 在引号内）
 *   git status --short / git ls-files
 */
export function parseProbeCommand(input: string): ProbeParseResult {
  const text = String(input ?? "").trim();
  if (!text) return { ok: false, reason: "命令为空" };
  if (text.length > MAX_COMMAND_CHARS) {
    return { ok: false, reason: `命令过长（${text.length} > ${MAX_COMMAND_CHARS} 字符）：请拆成多条短命令` };
  }
  const split = splitProbeArgs(text);
  if (!split.ok) return { ok: false, reason: split.reason };
  const tokens = split.tokens;
  if (!tokens.length) return { ok: false, reason: "命令为空" };
  const raw0 = tokens[0];
  const file = probeBinaryName(raw0);
  // 垫片防线：.cmd/.bat/.ps1/.com 及 npm 等垫片名，解析到的是 shim → 后端走 cmd.exe /C。
  if (SHIM_EXT_RE.test(raw0)) {
    return { ok: false, reason: `「${raw0}」是脚本/垫片扩展名：会经 cmd.exe /C 执行（参数可注入），已拒绝` };
  }
  if (SHIM_NAMES.has(file)) {
    return { ok: false, reason: `「${file}」是垫片命令（.cmd/.bat），会经 cmd.exe /C 执行（参数可注入），已拒绝` };
  }
  if (!(PROBE_BINARIES as readonly string[]).includes(file)) {
    return {
      ok: false,
      reason: `「${file || tokens[0]}」不在只读探针白名单内（允许：${PROBE_BINARIES.join(" / ")}）`,
    };
  }
  const args = tokens.slice(1);
  const denied = checkArgs(file, args);
  if (denied) return { ok: false, reason: denied };
  return { ok: true, cmd: { file, args } };
}
