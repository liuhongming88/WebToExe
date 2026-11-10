// P1-5 主脑协议闭环（Brain Protocol Loop）：
//   主脑（主导 Agent）按协议发出「write_file → compile → apply_patch → compile → finish」的
//   确定性工具调用序列；平台作为无脑执行器，真实驱动 Tool Registry 完成落盘 / 编译 / 补丁，
//   并把每一步以结构化事件 + 前端日志的形式广播给监控端。
//
// 与 runModelToolLoop 的区别：
//   - 后者由「模型 tool_calls」驱动（模型决定下一步）；本模块由「确定性主脑计划」驱动，
//     用于验证协议闭环、日志顺序、状态切换与 Guardian 熔断，不依赖模型通道。
//   - 每个动作同步写前端日志（useLogStore）并维护 phase 状态机，供 UI 与测试直接断言。
//   - 编译失败不中断协议（主脑可继续打补丁重试），但连续失败达到阈值时由 Guardian 熔断，
//     防止「写错 → 编译失败 → 再写错」死循环。
//
// 工具名与模型 Schema 完全一致：write_file / compile / apply_patch / finish 都是
// toolRegistry 里真实注册并暴露给模型（toolSchemasForModel）的动作，保证「测试协议 =
// 模型能发出的动作」。
import { executeTool, type ToolCall, type ToolContext, type ToolResult } from "./toolRegistry";
import { useGuardianStore } from "./guardian";
import { useLogStore } from "./log";

/** 主脑协议动作：write_file（写入源码）/ compile（编译）/ apply_patch（补丁）/ finish（收尾） */
export type BrainAction =
  | { type: "write_file"; code: string; path?: string }
  | { type: "compile"; buildType?: string }
  | { type: "apply_patch"; patch?: string; code?: string; path?: string }
  | { type: "finish"; summary?: string };

/** 主脑协议状态机（phase）：idle → writing → compiling → patching → failed / success */
export type BrainPhase = "idle" | "writing" | "compiling" | "patching" | "failed" | "success";

export type BrainStopReason = "finish" | "guardian_tripped" | "compile_failed" | "empty_plan";

/** 一次协议事件的广播记录（seq 即前端日志的写入顺序） */
export interface BrainEvent {
  seq: number;
  action: BrainAction["type"] | "guardian";
  phase: BrainPhase;
  text: string;
  level: "info" | "ok" | "warn" | "err";
  ok?: boolean;
}

export interface BrainProtocolOptions extends ToolContext {
  /** 连续编译失败熔断阈值（默认取 Guardian repeatTimes，即 2） */
  maxCompileFailures?: number;
  /** 是否写入前端日志（默认 true；关闭时仅记录 events，供纯逻辑测试） */
  pushLogs?: boolean;
}

export interface BrainProtocolResult {
  ok: boolean;
  phase: BrainPhase;
  stopReason: BrainStopReason;
  /** 前端按序接收到的协议事件（与日志写入顺序一致） */
  events: BrainEvent[];
  /** 每个动作的真实工具执行轨迹 */
  steps: Array<{ action: BrainAction["type"]; result: ToolResult }>;
  compileAttempts: number;
  compileFailures: number;
  tripped: boolean;
  tripReason: string;
}

/**
 * 执行主脑协议闭环。
 * - write_file：整份写入源码（走 write_file 工具 → api.writeCode）；
 * - compile：触发构建（走 compile 工具 → api.startBuild），失败记入 Guardian 报错签名；
 * - apply_patch：应用 SEARCH/REPLACE 补丁（或整份 code 兜底）；
 * - finish：成功收尾。
 *
 * 编译失败不中止协议（主脑可继续打补丁），但满足以下任一条件立即熔断：
 *   ① Guardian 检测到同一报错连续出现 ≥ repeatTimes 次；
 *   ② 编译连续失败 ≥ maxCompileFailures 次（模块侧兜底阈值）。
 */
export async function runBrainProtocol(
  actions: BrainAction[],
  opts: BrainProtocolOptions = {},
): Promise<BrainProtocolResult> {
  const log = opts.pushLogs === false ? null : useLogStore();
  const guardian = useGuardianStore();
  const maxCompileFailures = Math.max(1, opts.maxCompileFailures ?? guardian.repeatTimes);

  const events: BrainEvent[] = [];
  const steps: Array<{ action: BrainAction["type"]; result: ToolResult }> = [];
  let seq = 0;
  let phase: BrainPhase = "idle";
  let compileAttempts = 0;
  let compileFailures = 0;
  let tripped = false;
  let tripReason = "";

  const emit = (
    action: BrainEvent["action"],
    phaseAfter: BrainPhase,
    text: string,
    level: BrainEvent["level"],
    ok?: boolean,
  ): void => {
    events.push({
      seq: ++seq,
      action,
      phase: phaseAfter,
      text,
      level,
      ...(ok !== undefined ? { ok } : {}),
    });
    if (log) log.push(action === "guardian" ? "GUARDIAN" : "AGENT", text, level);
  };

  if (!actions.length) {
    return {
      ok: false,
      phase,
      stopReason: "empty_plan",
      events,
      steps,
      compileAttempts,
      compileFailures,
      tripped,
      tripReason,
    };
  }

  for (const a of actions) {
    if (tripped) break;
    let call: ToolCall;

    if (a.type === "write_file") {
      phase = "writing";
      call = { name: "write_file", args: { code: a.code, ...(a.path ? { path: a.path } : {}) } };
      const r = await executeTool(call, opts);
      steps.push({ action: "write_file", result: r });
      if (r.ok) {
        const data = r.data as { entryPath?: string; mode?: string } | undefined;
        emit("write_file", phase, `✍️ 主脑写入源码（${data?.entryPath ?? "src/main.cpp"}）`, "ok", true);
      } else {
        emit("write_file", phase, `✍️ 主脑写入失败：${r.error?.message}`, "err", false);
      }
      continue;
    }

    if (a.type === "compile") {
      phase = "compiling";
      compileAttempts++;
      call = { name: "compile", args: a.buildType ? { type: a.buildType } : {} };
      const r = await executeTool(call, opts);
      steps.push({ action: "compile", result: r });
      if (r.ok) {
        phase = "success";
        emit("compile", phase, `🔨 编译通过（第 ${compileAttempts} 次尝试）`, "ok", true);
      } else {
        phase = "failed";
        emit("compile", phase, `🔨 编译失败（第 ${compileAttempts} 次）：${r.error?.message}`, "err", false);
        compileFailures++;
        // 交给 Guardian：同一报错连续出现 ≥ repeatTimes 次 → 熔断
        guardian.noteError(r.error?.code ?? `COMPILE_${compileAttempts}`);
        if (guardian.tripped) {
          tripped = true;
          tripReason = guardian.tripReason;
          emit("guardian", phase, `🛡️ Guardian 已熔断：${tripReason}`, "err", false);
          break;
        }
        // 模块侧兜底：即使 Guardian 阈值未到，连续失败也强制熔断
        if (compileFailures >= maxCompileFailures) {
          tripped = true;
          tripReason = `编译连续失败 ${compileFailures} 次`;
          if (!guardian.tripped) guardian.trip(tripReason);
          emit("guardian", phase, `🛡️ 主脑协议熔断：${tripReason}`, "err", false);
          break;
        }
      }
      continue;
    }

    if (a.type === "apply_patch") {
      phase = "patching";
      call = {
        name: "apply_patch",
        args: {
          ...(a.patch ? { patch: a.patch } : {}),
          ...(a.code ? { code: a.code } : {}),
          ...(a.path ? { path: a.path } : {}),
        },
      };
      const r = await executeTool(call, opts);
      steps.push({ action: "apply_patch", result: r });
      if (r.ok) {
        const data = r.data as { applied?: number; mode?: string } | undefined;
        emit("apply_patch", phase, `🧩 主脑补丁已应用（${data?.mode ?? "patch"}，applied=${data?.applied ?? "-"}）`, "ok", true);
      } else {
        emit("apply_patch", phase, `🧩 主脑补丁失败：${r.error?.message}`, "err", false);
      }
      continue;
    }

    // finish：成功收尾
    phase = "success";
    call = { name: "finish", args: a.summary ? { summary: a.summary } : {} };
    const r = await executeTool(call, opts);
    steps.push({ action: "finish", result: r });
    const summary = (r.data as { summary?: string } | undefined)?.summary ?? "完成";
    emit("finish", phase, `🏁 主脑完成：${summary}`, "ok", true);
    return {
      ok: true,
      phase,
      stopReason: "finish",
      events,
      steps,
      compileAttempts,
      compileFailures,
      tripped,
      tripReason,
    };
  }

  // 计划耗尽仍未 finish：按是否熔断 / 是否处于失败态定因
  const stopReason: BrainStopReason = tripped
    ? "guardian_tripped"
    : compileFailures > 0 && phase === "failed"
      ? "compile_failed"
      : "finish";
  return {
    ok: !tripped && compileFailures === 0,
    phase,
    stopReason,
    events,
    steps,
    compileAttempts,
    compileFailures,
    tripped,
    tripReason,
  };
}
