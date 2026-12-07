// utils/diagnostics.ts — 一键诊断包：把分散在各 store / IPC 的诊断信息拼成一段可读文本。
//
// 纯函数（无 IPC / DOM），输入由 SysDiagPanel 汇总；输出直接交给后端 write_diagnostics 落盘。
// 目标：用户遇到问题复制给开发者就能复现定位，而不是来回截屏。

/** 系统日志行（useLogStore().entries 的兼容子集） */
export interface DiagLogLike {
  time?: string;
  tag?: string;
  level?: string;
  text?: string;
  detail?: string;
}

/** 环境探测项（env_scan 的兼容子集） */
export interface DiagEnvLike {
  id?: string;
  kind?: string;
  present?: boolean;
  version?: string;
  includeDir?: string;
}

export interface DiagInput {
  app?: { version?: string; platform?: string };
  env?: DiagEnvLike[];
  logs?: DiagLogLike[];
  traceJson?: string;
  traceSummaryText?: string;
  projectRoot?: string | null;
  recentProjects?: Array<{ path?: string } | string>;
  provider?: { id?: string; model?: string; baseUrl?: string };
  buildStage?: string;
  generatedAt?: number;
}

/** 日志只带最近 N 条（避免几十 MB 日志把诊断包撑爆） */
export const LOG_CAP = 200;
/** trace JSON 只带前 N 字符 */
export const TRACE_CAP = 20000;

/** 截断长文本并标注省略（用于 trace / 超长 detail） */
export function capText(text: string, max: number): string {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（已省略 ${s.length - max} 字符）`;
}

function fmtTs(ts?: number): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

/** 拼装诊断文本（UTF-8，纯文本 + 简单分节） */
export function buildDiagnosticsText(input: DiagInput): string {
  const app = input.app ?? {};
  const env = input.env ?? [];
  const logs = input.logs ?? [];
  const recent = input.recentProjects ?? [];
  const provider = input.provider ?? {};
  const out: string[] = [];

  out.push("=== WebToExeLhm 诊断包 ===");
  out.push(`生成时间: ${fmtTs(input.generatedAt)}`);
  out.push(`版本: ${app.version ?? "?"}`);
  out.push(`平台: ${app.platform ?? "?"}`);
  out.push(`项目: ${input.projectRoot || "（未选择项目）"}`);
  out.push(`构建状态: ${input.buildStage || "—"}`);
  out.push(`Provider: ${provider.id ?? "?"} · 模型 ${provider.model || "?"} · ${provider.baseUrl || "?"}`);
  out.push("");

  out.push("=== 环境探测（env_scan） ===");
  if (env.length) {
    for (const e of env) {
      const state = e.present ? "✅ 存在" : "❌ 缺失";
      const ver = e.version ? ` · ${e.version}` : "";
      out.push(`[${e.kind ?? "?"}] ${e.id ?? "?"} ${state}${ver}`);
      if (e.includeDir) out.push(`    include: ${e.includeDir}`);
    }
  } else {
    out.push("（空）");
  }
  out.push("");

  out.push(`=== 最近系统日志（最近 ${Math.min(logs.length, LOG_CAP)} 条 / 共 ${logs.length} 条） ===`);
  const recentLogs = logs.slice(-LOG_CAP);
  if (recentLogs.length) {
    for (const l of recentLogs) {
      const head = `[${l.time ?? "?"}] [${l.tag ?? "?"}] [${l.level ?? "?"}] ${l.text ?? ""}`;
      out.push(head);
      if (l.detail && l.detail.length) out.push(`    · ${l.detail}`);
    }
  } else {
    out.push("（无）");
  }
  out.push("");

  out.push("=== Trace 时间线 ===");
  if (input.traceSummaryText) out.push(input.traceSummaryText);
  const traceJson = input.traceJson ? capText(input.traceJson, TRACE_CAP) : "（无会话）";
  out.push(traceJson);
  out.push("");

  out.push("=== 最近项目 ===");
  if (recent.length) {
    for (const r of recent) {
      out.push(`- ${typeof r === "string" ? r : (r?.path ?? "?")}`);
    }
  } else {
    out.push("（无）");
  }

  return out.join("\n");
}
