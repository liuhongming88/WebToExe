// P0-3 Agent Loop 骨架（plan → act → observe）：
//   平台不再把「整段编译报错」直接丢给模型，而是先自己做一轮观察：
//   parse（结构化诊断）→ read_file（取报错行上下文）→ buildRepairPrompt（定点修复指令）。
// 同时提供通用 runAgentLoop：顺序执行 Tool Registry 调用，遇 finish / 错误 / 步数上限停止。
//
// P0 不接模型 tool_calls（网页 AI 仍只接收文本 Prompt），但循环、工具结果、停止原因
// 已经结构化，后续接 API 函数调用时无需重写。
import { buildSymbolBlock, indexCode, type IndexedLanguage } from "./codeIndex";
import {
  buildRepairPrompt,
  failureFingerprint,
  parseCompilerOutput,
  summarizeDiagnostics,
  type StructuredDiagnostic,
} from "./diagnostics";
import { executeTool, type ToolCall, type ToolContext, type ToolResult } from "./toolRegistry";
import { traceEvent } from "./trace";
import { useAutoScavengeStore } from "./autoScavenge";

export interface LoopContext extends ToolContext {
  /** 最多执行步数（默认 6） */
  maxSteps?: number;
  /** 历史失败指纹（用于「同一错误复读」告警） */
  previousFingerprints?: string[];
}

export interface LoopStep {
  step: number;
  call: ToolCall;
  result: ToolResult;
  note?: string;
}

export type LoopStopReason = "finish" | "max_steps" | "tool_error" | "needs_user" | "no_plan";

export interface LoopOutcome {
  ok: boolean;
  stopReason: LoopStopReason;
  steps: LoopStep[];
  summary: string;
}

/**
 * 顺序执行工具计划：
 * - finish → 立即成功结束；
 * - 工具失败 → 停止并返回 tool_error（把结构化错误交给上层，绝不吞掉）；
 * - 超过 maxSteps → 停止（防止死循环）。
 */
export async function runAgentLoop(plan: ToolCall[], ctx: LoopContext = {}): Promise<LoopOutcome> {
  if (!plan.length) {
    return { ok: false, stopReason: "no_plan", steps: [], summary: "没有可执行的工具计划" };
  }
  // 自动注入 Tool 权限审批黄卡回调（开发者模式 runPermission gate）
  // 上层未注入时默认走 autoScavenge 黄卡（Promise 化 + 气泡 UI）
  if (!ctx.confirmToolRun) {
    ctx.confirmToolRun = async (toolName, args, risk) => {
      try {
        const auto = useAutoScavengeStore();
        // low 风险理论上不会走到这里（checkPermissionGate 已提前放行），
        // 但 TypeScript 类型系统不买账——直接断言 medium|high
        return await auto.requestToolConfirm(toolName, args, risk as "medium" | "high");
      } catch {
        // 无 Pinia 实例（测试环境）时默认放行
        return true;
      }
    };
  }
  const maxSteps = Math.max(1, Math.min(24, ctx.maxSteps ?? 6));
  const steps: LoopStep[] = [];
  for (let i = 0; i < plan.length && i < maxSteps; i++) {
    const call = plan[i];
    const result = await executeTool(call, ctx);
    steps.push({ step: i + 1, call, result });
    if (call.name === "finish" && result.ok) {
      const data = result.data as { summary?: string } | undefined;
      return { ok: true, stopReason: "finish", steps, summary: data?.summary ?? "完成" };
    }
    if (!result.ok) {
      return {
        ok: false,
        stopReason: result.error?.code === "TOOL_UNAVAILABLE" ? "needs_user" : "tool_error",
        steps,
        summary: result.error?.message ?? "工具执行失败",
      };
    }
  }
  const reachedLimit = plan.length > maxSteps || steps.length >= maxSteps;
  return {
    ok: true,
    stopReason: reachedLimit ? "max_steps" : "finish",
    steps,
    summary: `已执行 ${steps.length} 个工具步骤`,
  };
}

export interface DiagnoseInput {
  /** 编译器 / 链接器原始输出（g++ stderr） */
  errorText: string;
  ctx?: ToolContext;
  language?: "cpp" | "html" | "python";
  /** 历史失败指纹 */
  previousFingerprints?: string[];
  /** 是否读取报错行上下文（默认 true，需 ctx.root） */
  readContext?: boolean;
}

export interface DiagnosisResult extends LoopOutcome {
  diagnostics: StructuredDiagnostic[];
  fingerprint: string;
  /** 定点修复 Prompt（无诊断时为空串，调用方回退到原整段报错） */
  repairPrompt: string;
}

/** 从源码中截取报错行附近片段（上下各 6 行） */
function snippetAround(code: string, line: number): string {
  if (!line || line < 1) return "";
  const lines = code.split(/\r?\n/);
  const from = Math.max(0, line - 7);
  const to = Math.min(lines.length, line + 6);
  return lines
    .slice(from, to)
    .map((text, i) => {
      const n = from + i + 1;
      return `${n === line ? ">" : " "} ${String(n).padStart(4)} | ${text.slice(0, 160)}`;
    })
    .join("\n");
}

/**
 * 编译失败观察循环（P0 的核心接线）：
 *   ① 解析诊断 → ② 读首个出错文件的报错行上下文 → ③ 生成定点修复 Prompt + 指纹。
 * 读文件失败不影响主流程：降级为纯诊断 Prompt。
 */
export async function diagnoseFailure(input: DiagnoseInput): Promise<DiagnosisResult> {
  const diagnostics = parseCompilerOutput(input.errorText);
  const steps: LoopStep[] = [];
  const fingerprint = failureFingerprint(diagnostics);
  traceEvent("diagnose", diagnostics.length > 0, summarizeDiagnostics(diagnostics), {
    fingerprint,
    count: diagnostics.length,
  });
  if (!diagnostics.length) {
    return {
      ok: false,
      stopReason: "no_plan",
      steps,
      summary: "未解析到结构化错误，回退整段报错",
      diagnostics,
      fingerprint,
      repairPrompt: "",
    };
  }

  let snippetBlock = "";
  let symbolBlock = "";
  const first = diagnostics.find((d) => d.file && d.line > 0);
  if (input.readContext !== false && input.ctx?.root && first) {
    const result = await executeTool(
      { name: "read_file", args: { path: first.file } },
      input.ctx,
    );
    steps.push({
      step: 1,
      call: { name: "read_file", args: { path: first.file } },
      result,
      note: "读取报错行上下文",
    });
    traceEvent("tool", result.ok, "read_file", { path: first.file, file: "diagnose" });
    const code = (result.data as { code?: string } | undefined)?.code ?? "";
    if (result.ok && code) {
      snippetBlock = snippetAround(code, first.line);
      // P1：静态索引出「报错行属于哪个函数 / 类 + 相关符号是否已定义」
      const lang = indexLanguageOf(input.language);
      if (lang) {
        symbolBlock = buildSymbolBlock(indexCode(code, lang), {
          line: first.line,
          diagnostics,
        });
      }
    }
  }

  const base = buildRepairPrompt(diagnostics, {
    language: input.language,
    fingerprint,
    previousFingerprints: input.previousFingerprints ?? [],
  });
  const repairPrompt = [base, symbolBlock, snippetBlock ? `【出错行上下文（> 为报错行）】\n${snippetBlock}` : ""]
    .filter(Boolean)
    .join("\n\n");

  return {
    ok: true,
    stopReason: "finish",
    steps,
    summary: summarizeDiagnostics(diagnostics),
    diagnostics,
    fingerprint,
    repairPrompt,
  };
}

/** 诊断语言 → 索引语言（python 暂无索引器，跳过） */
function indexLanguageOf(language?: "cpp" | "html" | "python"): IndexedLanguage | null {
  if (language === "html") return "html";
  if (language === "python") return null;
  return "cpp";
}

export interface EnrichInput {
  diagnostics: StructuredDiagnostic[];
  ctx?: ToolContext;
  language?: "cpp" | "html" | "python";
  /** 最多读取几个报错文件（默认 2） */
  maxFiles?: number;
}

/**
 * 给已有修复 Prompt 补「符号上下文」：按诊断里的报错文件逐个读取并索引。
 * 用于 agent.retryWith 这类已经自行生成 Prompt 的链路；任何一步失败都保持原 Prompt。
 */
export async function enrichRepairPrompt(prompt: string, input: EnrichInput): Promise<string> {
  const lang = indexLanguageOf(input.language);
  if (!lang || !input.ctx?.root || !input.diagnostics.length) return prompt;
  const files = [
    ...new Set(input.diagnostics.filter((d) => d.file && d.line > 0).map((d) => d.file)),
  ].slice(0, Math.max(1, Math.min(4, input.maxFiles ?? 2)));
  const blocks: string[] = [];
  for (const file of files) {
    const r = await executeTool({ name: "read_file", args: { path: file } }, input.ctx);
    const code = (r.data as { code?: string } | undefined)?.code ?? "";
    if (!r.ok || !code) continue;
    const line = input.diagnostics.find((d) => d.file === file && d.line > 0)?.line ?? 0;
    const block = buildSymbolBlock(indexCode(code, lang), {
      line,
      diagnostics: input.diagnostics.filter((d) => d.file === file),
    });
    if (block) blocks.push(`${block}\n- 文件：${file}`);
  }
  return blocks.length ? `${prompt}\n\n${blocks.join("\n\n")}` : prompt;
}
