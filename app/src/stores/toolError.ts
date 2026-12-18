// 结构化工具错误（结构化错误反馈）。
//
// 目的：把「原始 stderr / 自由文本」收敛成稳定结构，让主脑能直接读到
//   code（可判定） + message（人话） + context（文件/行号/列 + 修复建议）
// 而不是在一堆编译日志里猜。这是遏制「报错 → 盲目重试 → 再报错」循环的前提。
//
// 与 Rust 端 `ToolError` 结构保持一致（code / message / context.{file,line,column,suggestion}）。

export type ToolErrorCode =
  | "TOOL_NOT_FOUND"
  | "TOOL_UNAVAILABLE"
  | "BAD_ARGS"
  | "EXEC_FAILED"
  /** 编译前置校验：项目目录为空 / 缺核心入口文件，平台直接拒绝调用底层编译器 */
  | "NO_SOURCE_CODE"
  /** 编译/语法错误：已解析出文件与行号，模型应据此定点修复 */
  | "COMPILE_ERROR"
  /** 补丁无法应用（SEARCH 块未命中） */
  | "PATCH_MISMATCH"
  /** 权限审批黄卡被用户拒绝（开发者模式 runPermission gate） */
  | "TOOL_DENIED"
  /** V8.3 眼手增强：ref 绑定的快照已过期或界面已变，模型应重新 desktop_snapshot */
  | "STALE_REF"
  /**
   * P1-6 眼手三级兜底全失败：UIA 模式不可用、重定位重试失败、坐标/键盘兜底也不可行。
   * 模型应改用 desktop_look 看图 + desktop_input 坐标点击，或重新快照，禁止原样重试。
   */
  | "UIA_FALLBACK_EXHAUSTED"
  /** A 级命门写入守卫：覆盖项目入口/清单等命门文件前必须先 read_file 确认现状 */
  | "GUARDED_NEEDS_READ"
  /**
   * 并发写保护（revision / CAS）：手上的版本已被别人改过（并行会话先写了同一文件）。
   * 落盘层整笔拒绝，模型必须重新 read_file 拿最新内容后重做，不允许直接重试覆盖。
   */
  | "STALE_WRITE"
  /** read_skill 白名单拒绝：技能未安装 / 技能名非法 / 资料路径越界 */
  | "SKILL_NOT_INSTALLED"
  | "SKILL_NAME_INVALID"
  | "SKILL_NAME_EMPTY"
  | "SKILL_PATH_INVALID"
  /** read_skill 已通过白名单，但读盘失败（资料不存在 / 非文本 / 过大） */
  | "SKILL_READ_FAILED"
  /**
   * V9.0 P0 意图死锁：当前需求是删除文件/目录，却调用 write_file / write_text /
   * apply_patch / move_file 等写盘或搬移类工具——一律拒绝，只放行 delete_entry。
   */
  | "DELETE_INTENT_FORBID_WRITE"
  /**
   * V9.0 L6 反思铁律：同一工具 + 同一参数已连续执行两次仍无变化，第三次直接拦截。
   * 反思必须产出新动作，禁止用「重复同一条命令」冒充努力。
   */
  | "REPEATED_CALL"
  /** V9.0 MWG 门禁：产物违反现代 Web 规范（如 div onclick 无键盘支持、手写模态代替 <dialog>） */
  | "REJECTED_BY_MODERN_WEB_RULES"
  /**
   * Apple HIG 设计门禁：网页产物落盘即自动审查（无需用户点名），
   * 高危项（对比度不足 / 字号过小 / 触控目标过小 / 焦点不可见 / 内嵌私有字体）打回。
   */
  | "REJECTED_BY_DESIGN_GATE";

/** 结构化错误的上下文：给模型「修哪儿、怎么修」的最小必要信息 */
export interface ToolErrorContext {
  /** 出错文件（项目内相对路径优先） */
  file?: string;
  /** 行号（1 基） */
  line?: number;
  /** 列号（1 基） */
  column?: number;
  /** 修复建议（一句话，可直接执行的方向） */
  suggestion?: string;
  /** 原始输出（已截断）：仅在结构化信息不足时作兜底参考 */
  raw?: string;
}

/** TS 侧统一错误对象（Rust 端同名结构体的镜像） */
export interface ToolErrorPayload {
  code: ToolErrorCode;
  message: string;
  context?: ToolErrorContext;
}

/** 构造一个带结构化上下文的工具错误（executeTool 会原样保留 context） */
export function toolError(
  code: ToolErrorCode,
  message: string,
  context?: ToolErrorContext,
): Error {
  return Object.assign(new Error(message), { code, context });
}

/** 原始输出的保留上限：够定位问题，又不至于把上下文撑爆 */
const RAW_LIMIT = 2000;

/** g++ / clang：`path:line:col: error: message` */
const GCC_RE = /^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.+)$/;
/** MSVC：`path(line,col): error C1234: message` */
const MSVC_RE = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(fatal error|error|warning)\s*[A-Z]?\d*:\s*(.+)$/;
/** TypeScript：`path(line,col): error TS1234: message` */
const TS_RE = /^(.+?)\((\d+),(\d+)\):\s*error\s+TS\d+:\s*(.+)$/;
/** Python：`  File "x.py", line 12` 后跟消息行 */
const PY_FILE_RE = /^\s*File "(.+?)", line (\d+)/;

export interface CompilerDiagnostic {
  file?: string;
  line?: number;
  column?: number;
  severity: "error" | "fatal" | "warning";
  message: string;
  suggestion?: string;
}

/**
 * 常见编译错误的修复建议表（命中即给方向，未命中就不硬编，避免误导）。
 * 只写「一眼能定」的模式：模型拿到 suggestion 后应直接改代码，而不是重试编译。
 */
const SUGGESTIONS: Array<{ re: RegExp; hint: string }> = [
  { re: /was not declared in this scope|undeclared identifier|未声明/i, hint: "标识符未声明：检查拼写、是否漏了 #include 或提前声明；变量在作用域外使用需调整声明位置。" },
  { re: /expected [';']|expected ';'|缺少\s*;/i, hint: "缺少分号：给上一行语句补 `;`（注意结构体/类定义结尾的大括号后也要分号）。" },
  { re: /expected ['}\]]|expected '}'/i, hint: "大括号不配平：检查函数/if/for 的 `{}` 是否成对，或输出被截断。" },
  { re: /no such file or directory|fatal error: .*: No such file/i, hint: "头文件缺失：确认 #include 路径拼写；平台仅支持标准库与 Win32 API，禁止第三方图形库。" },
  { re: /'::' has not been declared|is not a member of|no member named/i, hint: "成员/命名空间不存在：确认命名空间（如 std::）与类成员名，必要时补 #include。" },
  { re: /undefined reference to/i, hint: "链接阶段缺少实现：函数只声明未定义，或漏了对应的 .cpp / 链接库。" },
  { re: /invalid conversion|cannot convert/i, hint: "类型不匹配：显式类型转换或改用正确类型的变量/参数。" },
  { re: /redefinition of|redeclared|重复定义/i, hint: "重复定义：同一符号被定义两次，改用头文件声明 + 单处定义。" },
  { re: /stray ['\\]|missing terminating/i, hint: "字符串/字符字面量未闭合：检查引号与转义（Windows 路径要写成 \\\\）。" },
  { re: /expected primary-expression|expected '\)'|expected expression/i, hint: "表达式语法错误：检查上一行是否漏了分号或括号不配对。" },
  { re: /LNK\d+|fatal error LNK|unresolved external/i, hint: "链接失败：确认已实现被调用的函数，或补上所需的 lib。" },
];

/** 从一条编译器消息推导修复建议；无把握时返回 undefined（不硬编） */
export function suggestFixFor(message: string): string | undefined {
  for (const s of SUGGESTIONS) {
    if (s.re.test(message)) return s.hint;
  }
  return undefined;
}

/**
 * 解析编译/语法检查输出为结构化诊断列表。
 * 只做「确定性解析」，解析不出就返回空数组 —— 由调用方决定是否回退到原始输出。
 */
export function parseCompilerDiagnostics(output: string): CompilerDiagnostic[] {
  const out: CompilerDiagnostic[] = [];
  const lines = String(output || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const ts = line.match(TS_RE);
    if (ts) {
      out.push({
        file: ts[1],
        line: Number(ts[2]),
        column: Number(ts[3]),
        severity: "error",
        message: ts[4].trim(),
        suggestion: suggestFixFor(ts[4]),
      });
      continue;
    }
    const gcc = line.match(GCC_RE);
    if (gcc) {
      const sev = gcc[4].startsWith("fatal") ? "fatal" : (gcc[4] as "error" | "warning");
      out.push({
        file: gcc[1],
        line: Number(gcc[2]),
        column: gcc[3] ? Number(gcc[3]) : undefined,
        severity: sev,
        message: gcc[5].trim(),
        suggestion: suggestFixFor(gcc[5]),
      });
      continue;
    }
    const msvc = line.match(MSVC_RE);
    if (msvc) {
      const sev = msvc[4].startsWith("fatal") ? "fatal" : (msvc[4] as "error" | "warning");
      out.push({
        file: msvc[1],
        line: Number(msvc[2]),
        column: msvc[3] ? Number(msvc[3]) : undefined,
        severity: sev,
        message: msvc[5].trim(),
        suggestion: suggestFixFor(msvc[5]),
      });
      continue;
    }
    const py = line.match(PY_FILE_RE);
    if (py) {
      // Python traceback：文件行 + 下一行源码 + 末行异常类型
      const last = lines[lines.length - 1]?.trim() ?? "";
      out.push({
        file: py[1],
        line: Number(py[2]),
        severity: "error",
        message: last || "Python 运行时错误",
        suggestion: suggestFixFor(last),
      });
    }
  }
  return out;
}

/**
 * 把构建失败终态转成结构化工具错误：
 * 能解析出诊断 → COMPILE_ERROR + 首个错误的位置/建议；
 * 解析不出 → 仍返回 COMPILE_ERROR，但保留 raw（供模型兜底判断），绝不当成成功。
 */
export function structureBuildFailure(input: {
  code?: string;
  error?: string;
  exitCode?: number | null;
}): { code: ToolErrorCode; message: string; context: ToolErrorContext } {
  const rawText = (input.error ?? "").trim();
  const diags = parseCompilerDiagnostics(rawText);
  const first = diags.find((d) => d.severity !== "warning") ?? diags[0];
  const head = first
    ? `${first.file ?? "源码"}:${first.line ?? "?"}${first.column ? `:${first.column}` : ""} ${first.message}`
    : rawText.split(/\r?\n/).find((l) => l.trim()) ?? "构建失败";
  return {
    code: "COMPILE_ERROR",
    message: head.slice(0, 400),
    context: {
      file: first?.file,
      line: first?.line,
      column: first?.column,
      suggestion:
        first?.suggestion ??
        "按 error 信息定点修改对应文件与行；不要在错误信息不明确时重复调用 compile。",
      // 已解析出诊断时不回灌原始输出：结构本身够定位，再带 raw 等于把信息翻倍
      // （A/B 实测：单错误 147 → 352 字符）。只有解析失败时才用 raw 兜底。
      raw: first ? undefined : rawText ? rawText.slice(0, RAW_LIMIT) : undefined,
    },
  };
}
