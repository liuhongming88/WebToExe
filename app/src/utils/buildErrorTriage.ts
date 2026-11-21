// 编译报错分诊（把一大坨 stderr 判成「这是哪一类错、这轮只该做什么」）。
//
// 要解决的问题：真实场景里 g++ / cmake / npm 一次吐 30~80 行，模型拿到后经常「顺手大改」——
// 改语法错时连结构一起重写、缺个头文件却去删功能、链接错却反复重生成整份源码，
// 结果是 2 轮修复用完还是失败（devmode 的 MAX_FIX_ROUNDS 只有 2）。
//
// 这里不调模型、不联网，纯确定性规则，只做三件事：
//   ① 判定类别（工具链 / 依赖 / 语法 / 类型 / 链接 / 环境 / 运行时 / 未知）；
//   ② 摘出证据行（前 3 条真正的错误行，而不是整段日志）；
//   ③ 给出「这一轮只做什么、禁止做什么」的修复指令。
//
// 与 capabilityGap 的分工：capabilityGap 管「缺什么、去哪装」；本模块管「这轮该怎么改代码」。
// 两者命中同一段文本时，先按本模块分诊定类，再交由 capabilityGap 给出安装路径（见 devmode 接线）。

export type BuildErrorKind =
  | "toolchain"
  | "dependency"
  | "environment"
  | "syntax"
  | "type"
  | "linker"
  | "runtime"
  | "unknown";

export interface BuildErrorTriage {
  kind: BuildErrorKind;
  /** 命中的证据行（最多 3 条，已裁剪到 120 字） */
  evidence: string[];
  /** 日志里给用户看的一行 */
  logLine: string;
  /** 注入修复 prompt 的「本轮只准做什么」 */
  directive: string;
}

/** 证据行：只收看起来像「错误本体」的行，避免把进度输出当证据 */
const EVIDENCE_RE =
  /(error|错误|fatal|undefined reference|not declared|No such file|cannot find|cannot open|expected|stray|Permission denied|Segmentation fault|core dumped|terminate called|EADDRINUSE|拒绝访问|找不到|未声明|未定义)/i;

const MAX_EVIDENCE = 3;
const EVIDENCE_MAX = 120;

function clip(line: string, max = EVIDENCE_MAX): string {
  const s = line.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function collectEvidence(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!EVIDENCE_RE.test(line)) continue;
    // 纯进度/统计行（"3 errors generated"）不算证据
    if (/^\d+\s+(errors?|warnings?)/i.test(line)) continue;
    const c = clip(line);
    if (out.includes(c)) continue;
    out.push(c);
    if (out.length >= MAX_EVIDENCE) break;
  }
  return out;
}

/** 优先级刻意排在「环境 / 工具链」之前：它们的报错会伪装成语法错（找不到头文件也是 fatal error） */
const RULES: Array<{ kind: BuildErrorKind; re: RegExp }> = [
  // 0. 机器/权限问题（最容易被误判成代码问题）
  {
    kind: "environment",
    re: /os error 5|Access is denied|Permission denied|拒绝访问|另一个程序正在使用|being used by another process|EADDRINUSE|端口.*被占用|read-only file system|磁盘空间不足|No space left/i,
  },
  // 1. 工具链缺失（g++ / cmake / node 不在 PATH）
  {
    kind: "toolchain",
    re: /不是内部或外部命令|is not recognized as an internal or external command|command not found|无法将.*识别为/i,
  },
  // 2. 依赖 / 头文件 / 库 / 包缺失
  {
    kind: "dependency",
    re: /fatal error:.*No such file or directory|cannot open source file|No such file or directory.*\.h|file not found|module not found|cannot find -l|could not find|Could not find a version|cannot find package|Cannot find module|npm ERR!.*(404|ETARGET)|is not in this registry|Package.*was not found|找不到头文件|无法打开.*\.h|未找到.*(包|库|模块)/i,
  },
  // 3. 链接错误（有声明无定义 / 没把源文件加进构建）
  {
    kind: "linker",
    re: /undefined reference to|ld returned|collect2|unresolved external symbol|multiple definition of|重复定义/i,
  },
  // 4. 语法错误
  {
    kind: "syntax",
    re: /expected ['"`;)\]}].*(before|at)|stray '\\|syntax error|invalid preprocessing directive|unexpected token|Unexpected end of input|expected expression|语法错误/i,
  },
  // 5. 类型 / 未声明标识符
  {
    kind: "type",
    re: /was not declared in this scope|not declared|unknown type name|no matching function|cannot convert|invalid conversion|incompatible types|no member named|未声明|类型不匹配/i,
  },
  // 6. 运行时崩溃（能编译但跑挂了）
  {
    kind: "runtime",
    re: /Segmentation fault|core dumped|terminate called|std::bad_alloc|panic:|Exception in thread|运行时错误/i,
  },
];

const DIRECTIVE: Record<BuildErrorKind, string> = {
  environment:
    "【本轮只做环境修复】报错来自机器状态（文件被占用 / 权限 / 端口 / 磁盘），不是代码逻辑问题。" +
    "请先解决占用与权限（关闭占用进程、换输出路径、换端口），禁止改业务代码来绕过；修不了就如实说明。",
  toolchain:
    "【本轮只做工具链修复】报错是「本机没有这个命令」，不是代码写错。" +
    "先按能力缺口流程装/定位工具链（check_env → install_env → auto_install_exe），禁止为此改写源码或删功能。",
  dependency:
    "【本轮只做依赖修复】报错是缺头文件 / 缺库 / 缺包。" +
    "只允许：补 include、补链接库、装依赖（含版本号按报错原文）。禁止删掉用到该依赖的功能来『让它编过』。",
  linker:
    "【本轮只做链接修复】报错是 undefined reference / multiple definition：符号有声明没定义，或同一符号定义了两份。" +
    "先确认定义在哪个文件、该文件是否进了构建列表、是否重复编译；禁止整份重写源码碰运气。",
  syntax:
    "【本轮只做语法修复】只改报错行及其上下各 3 行：补分号/括号/引号、修掉中文全角符号、删多余字符。" +
    "禁止改结构、改命名、改技术方案；改完必须保证其余代码逐字不变。",
  type:
    "【本轮只做类型修复】报错是标识符未声明或类型不匹配。" +
    "先核对真实声明与函数签名（不要凭记忆猜 API），再补类型/改调用；禁止用强制转换掩盖不匹配。",
  runtime:
    "【本轮只做运行时修复】代码能编过但运行崩溃。" +
    "先定位崩溃的那一行与触发输入，补空指针/越界/未初始化检查；禁止用 try/catch 吞掉异常假装修好。",
  unknown:
    "【本轮按报错原文逐条修】不改与报错无关的代码；修完自查每条报错是否消失。",
};

const LABEL: Record<BuildErrorKind, string> = {
  environment: "环境/权限",
  toolchain: "工具链缺失",
  dependency: "依赖缺失",
  syntax: "语法错误",
  type: "类型/未声明",
  linker: "链接错误",
  runtime: "运行时崩溃",
  unknown: "未分类",
};

/**
 * 分诊一段编译/构建输出。
 * 空文本返回 unknown（调用方不得据此编造类别）。
 */
export function triageBuildError(text: string, _language?: string): BuildErrorTriage {
  const raw = (text ?? "").trim();
  if (!raw) {
    return { kind: "unknown", evidence: [], logLine: "报错文本为空，无法分诊", directive: DIRECTIVE.unknown };
  }
  let kind: BuildErrorKind = "unknown";
  for (const rule of RULES) {
    if (rule.re.test(raw)) {
      kind = rule.kind;
      break;
    }
  }
  const evidence = collectEvidence(raw);
  const head = evidence[0] ?? clip(raw.split(/\r?\n/)[0] ?? "");
  const logLine = evidence.length
    ? `${LABEL[kind]}（${evidence.length} 条证据）｜首条：${head}`
    : `${LABEL[kind]}（无明确证据行）`;
  return { kind, evidence, logLine, directive: DIRECTIVE[kind] };
}

/** 注入修复 prompt 的一段（含证据，避免把 3KB 日志整段回传） */
export function triageRepairInstruction(t: BuildErrorTriage): string {
  const ev = t.evidence.length ? `\n关键报错行：\n${t.evidence.map((e) => `- ${e}`).join("\n")}` : "";
  return `${t.directive}${ev}`;
}
