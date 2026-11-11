// 验证阶段钩子核心逻辑（纯函数，依赖注入，便于单测）。
// 契约：docs/plugin-contract.md §2.5。宿主不写死验证逻辑，具体判定由插件实现。
import { errMsg, type CallPluginResult } from "../api/invoke";

/** 验证阶段钩子：单插件调用超时（ms），对齐 toolchain RPC 超时语义（契约 §2.5） */
export const VERIFY_PLUGIN_TIMEOUT_MS = 2000;
/** 验证阶段钩子：全部 verify 插件的整体时间预算（ms） */
export const VERIFY_TOTAL_BUDGET_MS = 8000;
/** verify 失败喂回修复后，最多允许的重试轮次（超限终止，防无限烧 token） */
export const MAX_VERIFY_RETRIES = 2;

export interface VerifyPluginLike {
  id: string;
  name?: string;
  enabled: boolean;
}

/** 日志级别（与 log.ts 的 LogLevel 同形，避免纯函数文件耦合 log.ts） */
export type VerifyLogLevel = "info" | "ok" | "warn" | "err";

export interface VerifyDeps {
  verifiers: VerifyPluginLike[];
  callPlugin: (params: {
    pluginId: string;
    method: string;
    params: Record<string, unknown>;
  }) => Promise<CallPluginResult | string>;
  currentType: string;
  /** 验证失败回调：递增失败计数 + 喂回修复 Prompt；返回 false 供调用方短路停止 */
  onFail: (msg: string) => false;
  log?: (msg: string, level?: VerifyLogLevel) => void;
  pluginTimeoutMs?: number;
  totalBudgetMs?: number;
}

const TIMEOUT_TOKEN = "__verify_timeout__";

/** 验证失败回证据（纯函数，便于单测）：产物路径 + 构建类型 + 插件名 + 插件完整返回。
 *  失败分支用它拼 onFail 的 detailOverride，让 AI 修复时有据可依
 *  （不再只有一句「判定不通过」，而是知道具体插件、产物、构建类型与插件返回的判定依据）。
 *  移植自 75902fb，并入纯函数化骨架。 */
export function verifyEvidenceText(
  out: string,
  buildType: string,
  label: string,
  r?: { ok?: boolean; error?: { message?: string; code?: string; detail?: string }; result?: unknown },
  reason = "判定不通过",
): string {
  let raw = "（无返回）";
  if (r) {
    try {
      raw = JSON.stringify({ ok: r.ok, error: r.error, result: r.result }).slice(0, 2000);
    } catch {
      raw = "（插件返回无法序列化）";
    }
  }
  return [
    `【验证插件${reason}】${label}`,
    `产物路径：${out}`,
    `构建类型：${buildType}`,
    `插件返回：${raw}`,
  ].join("\n");
}

/** 构建后验证核心：串行调用启用中的 verify 插件（契约 §2.5）。
 *  - 无启用插件 → true（直通）；
 *  - 全部通过 → true；
 *  - 任一失败 / 异常 / 超时 → 调 onFail（带原因的文案）并返回 false。
 *  插件异常与超时按「验证未通过」处理，但文案标注「插件异常」，
 *  避免把「插件自身故障」误判为「产物不合格」而带偏修复方向。 */
export async function runVerifyPlugins(out: string, deps: VerifyDeps): Promise<boolean> {
  const verifiers = deps.verifiers.filter((p) => p.enabled);
  if (verifiers.length === 0) return true;
  const budgetStart = Date.now();
  const totalBudget = deps.totalBudgetMs ?? VERIFY_TOTAL_BUDGET_MS;
  const pluginTimeout = deps.pluginTimeoutMs ?? VERIFY_PLUGIN_TIMEOUT_MS;
  for (const v of verifiers) {
    const label = v.name || v.id;
    const remaining = totalBudget - (Date.now() - budgetStart);
    if (remaining <= 0) {
      return deps.onFail(`验证插件 ${label} 调用超时（整体预算 ${totalBudget}ms 耗尽，插件异常）`);
    }
    try {
      const r = await Promise.race([
        deps.callPlugin({
          pluginId: v.id,
          method: "verify",
          params: { artifactPath: out, buildType: deps.currentType },
        }),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve(TIMEOUT_TOKEN), Math.min(pluginTimeout, remaining)),
        ),
      ]);
      if (r === TIMEOUT_TOKEN) {
        return deps.onFail(`验证插件 ${label} 调用超时（>${pluginTimeout}ms，插件异常，非产物不合格）`);
      }
      if (typeof r === "string") {
        const evidence = verifyEvidenceText(out, deps.currentType, label, undefined, "调用异常");
        return deps.onFail(`${evidence}\n验证错误：${r}`);
      }
      // 允许插件在 result 里细化判定（result.ok === false → 验证不通过）
      const body = (r.result ?? {}) as { ok?: boolean; error?: string; message?: string };
      const failMsg = r.error?.message ?? body.error ?? body.message;
      if (!r.ok || body.ok === false) {
        // 回证据：产物路径 + 构建类型 + 插件完整返回，让 AI 修复有据可依
        const evidence = verifyEvidenceText(out, deps.currentType, label, r);
        return deps.onFail(`${evidence}\n验证错误：${failMsg ?? `${label} 验证未通过`}`);
      }
      deps.log?.(`验证插件 ${label} 通过。`, "ok");
    } catch (e) {
      const evidence = verifyEvidenceText(out, deps.currentType, label, undefined, "执行异常");
      return deps.onFail(`${evidence}\n验证错误：${errMsg(e)}`);
    }
  }
  return true;
}
