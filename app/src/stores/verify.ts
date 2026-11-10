// P3 行为验证：不只看「编译通过」，还看「跑起来对不对」。
//   - probeCpp：调用后端运行探针，返回退出码 / stdout / stderr / 超时 / 异常秒退；
//   - probeHtml：对生成的 H5 做静态行为断言（DOM 引用、事件处理器、脚本存在）。
// 纯逻辑 + 一个 IPC 包装，便于在单测里用 jsdom 复现真实点击行为。
import { api } from "../api/invoke";
import { indexHtml } from "./codeIndex";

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
}

const BUILTIN_HANDLERS = new Set(["alert", "confirm", "prompt", "console", "location", "history", "open"]);

/**
 * H5 静态行为断言（无浏览器也能跑）：
 *   ① 结构：html / body；
 *   ② DOM 引用：getElementById 引用的 id 必须真实存在；
 *   ③ 内联事件：onclick="foo()" 的 foo 必须有定义（或内置函数）；
 *   ④ 脚本：存在事件监听时必须有 <script>。
 * 这些是真机浏览器最容易报「null 属性 / foo is not defined」的前置条件。
 */
export function probeHtml(code: string): H5ProbeResult {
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

  return {
    ok: assertions.every((a) => a.ok),
    assertions,
    summary: assertions.every((a) => a.ok)
      ? "H5 结构 / DOM 引用 / 事件处理器断言全部通过"
      : assertions.filter((a) => !a.ok).map((a) => a.message).join("；"),
  };
}
