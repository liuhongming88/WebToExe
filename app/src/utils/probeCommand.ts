// 只读探针命令（probe_command）的解析与白名单校验 —— 纯函数，可单测。
//
// 为什么需要它：
//   分析车道过去只能用 list_dir / read_file / grep，拿不到「真实计数」（文件行数、源码份数、
//   测试通过数），模型只能凭记忆估，于是出现「298 行报成 305、48 个测试报成 27」这类错。
//   本模块把「能跑但只读」的最小命令集放给模型，让数字由命令产出。
//
// 安全边界（三道）：
//   1) 不经过 shell：直接 spawn 可执行文件 + argv，管道/重定向/命令串联一律拒；
//   2) 可执行文件白名单：rg / findstr / where / git（只读子命令）/ npm（版本与 ls）；
//   3) 危险参数拒绝：如 rg --pre（可执行外部程序）、git -c / --exec-path / --output。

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

/** shell 元字符：出现即拒（我们不走 shell，这些字符只会意味着用户/模型想串联命令） */
const SHELL_META = /[|&;<>^%!`$\r\n]/;

/** 允许的可执行文件（展示用，也是白名单的唯一事实来源） */
export const PROBE_BINARIES = ["rg", "findstr", "where", "git", "npm"] as const;

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "cat-file",
  "count-objects",
  "for-each-ref",
  "diff-tree",
  "diff-index",
  "diff-files",
  "config",
]);

/** git 里会改变执行环境或写文件的参数 */
const GIT_DENY_FLAG = /^(-c$|-c.+|-C$|-C.+|--exec-path(=|$)|--upload-pack(=|$)|--git-dir(=|$)|--work-tree(=|$)|--output(=|$))/;

/** rg 里能执行外部程序 / 解压执行 / 换调用程序的参数 */
const RG_DENY_FLAG = /^(--pre(=|$)|--pre-glob(=|$)|--search-zip$|-z$|--hostname-bin(=|$))/;

/** npm 只允许版本查询与依赖列表 */
const NPM_ALLOW = new Set(["-v", "--version", "ls", "list", "ll", "la"]);
const NPM_LS_FLAG = /^(--depth(=|$)|--json$|--all$|--long$|--parseable$|--prod$|--omit(=|$)|-g$|--global$|--silent$)/;

/**
 * 把命令字符串切成 argv：支持双引号/单引号包裹含空格参数；
 * 引号外出现 shell 元字符一律拒绝（我们不做 shell 解释）。
 */
export function splitProbeArgs(input: string): { ok: true; tokens: string[] } | { ok: false; reason: string } {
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
    if (SHELL_META.test(ch)) {
      return {
        ok: false,
        reason: `含有 shell 元字符「${ch}」：只读探针只接受单条命令，不支持管道 / 重定向 / 串联`,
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

/** 取可执行文件名：去目录、去 .exe/.cmd/.bat、小写 */
export function probeBinaryName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/** 校验单个二进制的参数；返回拒绝原因，通过返回 null */
function checkArgs(file: string, args: string[]): string | null {
  if (file === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub) return "git 需要只读子命令，如 `git status --short`、`git ls-files`";
    if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
      return `git 子命令「${sub}」不在只读白名单内（允许：status/log/diff/show/ls-files/rev-parse/grep 等）`;
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === sub) continue;
      if (GIT_DENY_FLAG.test(a)) return `git 参数「${a}」会改变执行环境或写输出文件，已拒绝`;
      // git config 只有查询是只读的
      if (sub === "config" && (a === "--get" || a.startsWith("--get=") || a === "--list" || a === "-l")) continue;
    }
    if (sub === "config" && !args.some((a) => a === "--get" || a.startsWith("--get=") || a === "--list" || a === "-l")) {
      return "git config 只允许查询：请用 `git config --get <key>` 或 `git config --list`";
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
  if (file === "npm") {
    const sub = args[0];
    if (!sub || !NPM_ALLOW.has(sub)) return "npm 只允许 `npm ls`（依赖列表）或 `npm -v`";
    if (sub !== "ls" && sub !== "list" && sub !== "ll" && sub !== "la") {
      return args.length > 1 ? "npm 只读模式只允许 `npm -v`" : null;
    }
    for (const a of args.slice(1)) {
      if (!NPM_LS_FLAG.test(a)) return `npm ls 参数「${a}」不在只读白名单内`;
    }
    return null;
  }
  return `「${file}」不在只读探针白名单内`;
}

/**
 * 解析并校验一条只读探针命令。
 * 用法示例（都会通过）：
 *   rg --files src                  → 列文件，stdoutLines 即文件数
 *   rg -c "export function" src     → 每个命中文件计数
 *   findstr /R /N "^" src/main.rs   → 打印行号，stdoutLines 即行数
 *   git status --short / git ls-files
 *   npm ls --depth=0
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
  const file = probeBinaryName(tokens[0]);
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
