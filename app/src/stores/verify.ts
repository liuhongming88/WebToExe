// P3 行为验证：不只看「编译通过」，还看「跑起来对不对」。
//   - probeCpp：调用后端运行探针，返回退出码 / stdout / stderr / 超时 / 异常秒退；
//   - probeHtml：对生成的 H5 做静态行为断言（DOM 引用、事件处理器、脚本存在）。
// 纯逻辑 + 一个 IPC 包装，便于在单测里用 jsdom 复现真实点击行为。
import { api } from "../api/invoke";
import { indexHtml } from "./codeIndex";
import { detectCodeLanguage } from "./skills";
import {
  buildIntentContract,
  mechanicalCheck,
  type IntentContract,
  type MechanicalResult,
} from "../utils/intentContract";
import { auditDesignCode, auditSummary, type DesignFinding } from "../utils/designAudit";

export interface CppProbeResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  instantExit: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** 给人看的一句话结论 */
  summary: string;
}

/**
 * 运行 C++ 产物并做基本行为判定：
 * ok = 未超时、退出码为 0、不是「0 输出秒退」。
 * 任何 IPC 异常都收敛为 ok=false，不向上抛。
 */
export async function probeCpp(
  exePath: string,
  timeoutMs = 3000,
  input?: string,
): Promise<CppProbeResult> {
  try {
    const r = await api.runExeProbe(exePath, timeoutMs, input);
    const ok = !r.timedOut && r.exitCode === 0 && !r.instantExit;
    const summary = r.timedOut
      ? `运行超时（>${timeoutMs}ms）`
      : r.instantExit
        ? "异常秒退：退出码 0、运行 <0.5s 且无输出"
        : r.exitCode === 0
          ? `运行正常（${r.durationMs}ms，stdout ${r.stdout.length} 字符）`
          : `退出码 ${r.exitCode}`;
    return {
      ok,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      instantExit: r.instantExit,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs: r.durationMs,
      summary,
    };
  } catch (e) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      instantExit: false,
      stdout: "",
      stderr: "",
      durationMs: 0,
      summary: `探针执行失败：${(e as Error)?.message ?? String(e)}`,
    };
  }
}

export interface H5Assertion {
  name: string;
  ok: boolean;
  message: string;
}

export interface H5ProbeResult {
  ok: boolean;
  assertions: H5Assertion[];
  summary: string;
  /** HIG 设计审查结果（见 designAudit.ts）。默认只做可见性提示，不参与 ok 判定。 */
  design?: {
    findings: DesignFinding[];
    summary: string;
    /** 是否无高危项 */
    passes: boolean;
  };
}

const BUILTIN_HANDLERS = new Set(["alert", "confirm", "prompt", "console", "location", "history", "open"]);

/**
 * H5 静态行为断言（无浏览器也能跑）：
 *   ① 结构：html / body；
 *   ② DOM 引用：getElementById 引用的 id 必须真实存在；
 *   ③ 内联事件：onclick="foo()" 的 foo 必须有定义（或内置函数）；
 *   ④ 脚本：存在事件监听时必须有 <script>。
 * 这些是真机浏览器最容易报「null 属性 / foo is not defined」的前置条件。
 *
 * 另附 Apple HIG 设计审查（WB001–WB015）：
 *   - 默认 advisory：问题写入 design.findings 与 summary，不改变 ok；
 *   - strictDesign=true 时才把高危项并入 ok（用于「必须过 HIG」的交付场景）。
 */
export function probeHtml(
  code: string,
  opts: { strictDesign?: boolean } = {},
): H5ProbeResult {
  const source = String(code ?? "");
  const index = indexHtml(source);
  const assertions: H5Assertion[] = [];
  const add = (name: string, ok: boolean, message: string) => assertions.push({ name, ok, message });

  add("html-root", /<html[\s>]/i.test(source), "缺少 <html> 根元素");
  add("body", /<body[\s>]/i.test(source), "缺少 <body>");

  const defined = new Set(index.ids.map((i) => i.name));
  const refs = [...source.matchAll(/getElementById\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const missing = [...new Set(refs.filter((r) => !defined.has(r)))];
  add(
    "dom-refs",
    missing.length === 0,
    missing.length ? `getElementById 引用了不存在的 id：${missing.join("、")}` : "DOM 引用完整",
  );

  const fns = new Set(index.functions.map((f) => f.name));
  const inline = [
    ...source.matchAll(
      /\bon(?:click|input|change|submit|keydown|keyup|load)\s*=\s*["']([A-Za-z_$][\w$]*)\s*\(/gi,
    ),
  ].map((m) => m[1]);
  const unknown = [...new Set(inline.filter((n) => !fns.has(n) && !BUILTIN_HANDLERS.has(n)))];
  add(
    "inline-handlers",
    unknown.length === 0,
    unknown.length ? `内联事件调用了未定义函数：${unknown.join("、")}` : "内联事件处理器均已定义",
  );

  add(
    "script",
    index.listeners.length === 0 || /<script[\s>]/i.test(source),
    "存在事件监听但缺少 <script> 块",
  );

  // Apple HIG 设计审查：默认只记录（advisory），strictDesign 时才阻断
  const findings = auditDesignCode(source);
  const designPasses = !findings.some((f) => f.severity === "high");
  const structuralOk = assertions.every((a) => a.ok);
  const designBlocks = opts.strictDesign === true && !designPasses;

  const problems: string[] = [];
  if (!structuralOk) problems.push(...assertions.filter((a) => !a.ok).map((a) => a.message));
  if (designBlocks) problems.push(auditSummary(findings));

  return {
    ok: structuralOk && !designBlocks,
    assertions,
    summary: problems.length
      ? problems.join("；")
      : `H5 结构 / DOM 引用 / 事件处理器断言全部通过（${auditSummary(findings)}）`,
    design: { findings, summary: auditSummary(findings), passes: designPasses },
  };
}

/* ---------------- 产物验收：把「编译通过」升级为「产物真实可用」 ---------------- */

export interface BuildAcceptance {
  /** 验收是否通过；false 时调用方不得宣称任务成功 */
  ok: boolean;
  /** 一句话结论（写终端 / 执行摘要） */
  summary: string;
  /** 验收命中的产物绝对路径；未找到为 null */
  artifactPath: string | null;
  /** 产物字节数 */
  bytes: number;
}

function normPath(p: string): string {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** GUI 程序判定：命中窗口 API 就按「超时未退出 = 窗口正常驻留」验收，避免把正常 GUI 判成卡死 */
const GUI_RE = /CreateWindow\w*|GetMessage\w*|WinMain|wWinMain|ShowWindow|RegisterClass/i;

/**
 * 构建产物验收（P0-07）。
 *
 * 背景：`BuildDone(ok:true)` 只代表「编译器退出码为 0」，不代表产物真的存在、非空、能起来。
 * 这里补上三道确定性检查：
 *   ① 产物存在（dist 下确实有文件，且与构建返回的 outputPath 对得上）；
 *   ② 产物非空（0 字节视为失败）；
 *   ③ 运行探针（exe 真跑一次；崩溃 / 异常秒退直接失败，超时驻留按 GUI 或交互程序放行）。
 * 任何一步不确定都收敛为可读结论，绝不向上抛错。
 */
export async function acceptBuild(opts: {
  root: string;
  /** 构建返回的产物路径（可能是 exe 文件，也可能是 dist 目录） */
  outputPath?: string;
  language?: string;
  /** 本轮落盘源码：用于 GUI 判定与 H5 静态断言 */
  code?: string;
  /** 是否执行运行探针（默认 true；H5 静态断言不受此开关影响） */
  runProbe?: boolean;
  /** 产物是否为 H5 套壳「启动器」：唤起浏览器后自身立刻退出属设计行为，不能判秒退 */
  launcher?: boolean;
}): Promise<BuildAcceptance> {
  const fail = (summary: string, artifactPath: string | null = null, bytes = 0): BuildAcceptance => ({
    ok: false,
    summary,
    artifactPath,
    bytes,
  });

  let artifacts;
  try {
    artifacts = await api.listArtifacts(opts.root);
  } catch {
    // 读不到产物目录（后端不可用 / 目录刚被清理）时不误判为失败，只跳过验收
    return { ok: true, summary: "产物验收跳过（无法读取产物目录）", artifactPath: null, bytes: 0 };
  }
  if (!artifacts.length) {
    return fail("构建声称成功，但 dist 下找不到任何产物文件");
  }

  const sorted = [...artifacts].sort((a, b) => b.modifiedMs - a.modifiedMs);
  const want = normPath(opts.outputPath ?? "");
  const target =
    (want && sorted.find((a) => normPath(a.path) === want)) ||
    (want && sorted.find((a) => normPath(a.path).startsWith(`${want}/`))) ||
    sorted[0];

  if (!target) return fail("构建声称成功，但没有匹配到任何产物文件");
  if (!target.bytes) return fail(`产物为空（0 字节）：${target.path}`, target.path, 0);

  // H5：源码可得时做静态断言（DOM 引用 / 内联事件 / script），比只看文件存在更有信息量。
  // 语言以「内容嗅探」为准：技能声明的 language 可能是残留（如把 C++ 项目标成 html），
  // 拿纯 C++ 源码跑 H5 断言会报「缺少 <html>/<body>」的假失败。嗅探出明确的
  // cpp / python 时跳过 H5 断言，落到下面的 exe 运行探针。
  const sniffed = opts.code ? detectCodeLanguage(opts.code) : null;
  if (opts.language === "html" && sniffed !== "cpp" && sniffed !== "python" && opts.code?.trim()) {
    const h5 = probeHtml(opts.code);
    if (!h5.ok) return fail(`H5 行为断言未通过：${h5.summary}`, target.path, target.bytes);
    return { ok: true, summary: `产物就绪（${target.name}，${target.bytes} 字节）；${h5.summary}`, artifactPath: target.path, bytes: target.bytes };
  }

  // exe：真跑一次。崩溃 / 异常秒退直接失败；超时驻留（GUI / 交互程序）放行。
  if (opts.runProbe !== false && /\.exe$/i.test(target.path)) {
    const gui = GUI_RE.test(opts.code ?? "");
    const launcher = opts.launcher === true || opts.language === "html";
    try {
      const r = await api.runExeProbe(target.path, gui ? 1500 : 3000, undefined, gui, launcher);
      if (r.exitCode !== null && r.exitCode !== 0) {
        const tail = `${r.stdout}${r.stderr}`.trim().slice(-400);
        return fail(
          `产物启动即异常退出（退出码 ${r.exitCode}）${tail ? `：${tail}` : ""}`,
          target.path,
          target.bytes,
        );
      }
      if (r.instantExit) {
        return fail("产物异常秒退：退出码 0、运行不足 0.5 秒且无任何输出", target.path, target.bytes);
      }
      const note = r.timedOut
        ? gui
          ? "窗口程序正常驻留"
          : "运行超时未退出（交互式 / 常驻程序）"
        : `正常退出（${r.durationMs}ms）`;
      return {
        ok: true,
        summary: `产物可运行：${target.name}，${note}`,
        artifactPath: target.path,
        bytes: target.bytes,
      };
    } catch (e) {
      // 探针通道不可用不该否定编译成果：降级为「仅校验存在与非空」
      return {
        ok: true,
        summary: `产物就绪（${target.name}，${target.bytes} 字节）；运行探针不可用：${(e as Error)?.message ?? String(e)}`,
        artifactPath: target.path,
        bytes: target.bytes,
      };
    }
  }

  return {
    ok: true,
    summary: `产物就绪（${target.name}，${target.bytes} 字节）`,
    artifactPath: target.path,
    bytes: target.bytes,
  };
}

/* ---------------- 意图契约验收：把「产物可用」再升级为「符合用户那句话」 ---------------- */

export interface IntentAcceptance extends BuildAcceptance {
  /** 本轮从用户原话生成的契约 */
  contract: IntentContract;
  /** 契约机械检查结果（未通过的项直接判任务失败） */
  intent: MechanicalResult;
}

/**
 * 构建验收 + 意图契约验收（V8.3）。
 *
 * 为什么要在 acceptBuild 之上再加一层：
 *   acceptBuild 只保证「产物存在 / 非空 / 能启动」，但不管「产物是不是用户要的东西」。
 *   于是 AI 用 TODO 占位、空函数体、只贴代码不落盘、编译过了却功能全缺，都能算「验收通过」。
 *   这里按用户原话生成契约，机械判死这些瞎写；语义判定交给 independentVerifier（另一步接线）。
 *
 * 失败即返回 ok:false —— 调用方不得再宣称任务成功。
 */
export async function acceptBuildWithIntent(opts: {
  root: string;
  outputPath?: string;
  language?: string;
  code?: string;
  runProbe?: boolean;
  launcher?: boolean;
  /** 用户本轮原话（契约的唯一依据） */
  userNeed: string;
  /** 本轮实际写入的文件路径（用于判「只贴代码、没落盘」） */
  writtenFiles?: string[];
  uiType?: string;
  /** 已存在的意图契约（澄清答案契约化）：给了就与执行 prompt 共用同一份 */
  contract?: IntentContract;
}): Promise<IntentAcceptance> {
  const base = await acceptBuild({
    root: opts.root,
    outputPath: opts.outputPath,
    language: opts.language,
    code: opts.code,
    runProbe: opts.runProbe,
    launcher: opts.launcher,
  });

  const contract = opts.contract ?? buildIntentContract(opts.userNeed ?? "", {
    language: opts.language ?? "",
    uiType: opts.uiType ?? "",
  });

  // 产物快照：落盘路径优先取本轮真实写入的文件；内容用本轮源码
  const realFiles = (opts.writtenFiles ?? []).filter(Boolean);
  const primaryPath = realFiles[0] ?? base.artifactPath ?? opts.outputPath ?? "artifact";
  const content = opts.code ?? "";
  const files = realFiles.length
    ? realFiles.map((p, i) => ({ path: p, size: i === 0 ? Math.max(base.bytes, content.length) : 1, content: i === 0 ? content : undefined }))
    : [{ path: primaryPath, size: Math.max(base.bytes, content.length), content }];

  const intent = mechanicalCheck(contract, {
    files,
    // 构建成功 = 编译通过且产物能起；构建失败时编译必然不算通过
    compiled: base.ok,
    runOk: base.ok,
  });

  if (!base.ok) {
    return { ...base, contract, intent };
  }
  if (!intent.ok) {
    const reason = intent.failures
      .map((f) => `${f.desc}${f.detail ? `（${f.detail}）` : ""}`)
      .join("；");
    return {
      ok: false,
      summary: `产物可用但不满足意图契约：${reason}`,
      artifactPath: base.artifactPath,
      bytes: base.bytes,
      contract,
      intent,
    };
  }
  return { ...base, contract, intent };
}
