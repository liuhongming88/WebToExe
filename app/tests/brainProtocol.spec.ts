// 主脑协议闭环端到端测试：
//   ① 正常修复闭环：write_file（故意写错）→ compile 失败 → apply_patch → compile 成功 → finish；
//   ② 日志顺序 + 状态切换严格匹配（含补丁失败后换锚点重试）；
//   ③ 死循环 → Guardian 熔断器正确拦截。
//
// 采用 Vitest + 内存项目 + mock api（真实驱动 toolRegistry / useLogStore / useGuardianStore）。
// 环境说明：测试文件顶部注释可加 @vitest-environment node（默认已是 node）。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { BrainAction } from "../src/stores/brainProtocol";

// ---- 内存项目与编译失败编排（mock 工厂闭包引用，运行时读取最新值） ----
const FILES: Record<string, string> = {
  "src/main.cpp": "#include <iostream>\nint main() {\n  std::cout << \"ok\" << std::endl;\n  return 0;\n}\n",
};
let buildCallCount = 0;
/** 第 N 次 build 调用被判定为失败（编译失败） */
let failBuildCalls: number[] = [];

// 故意写错：缺右大括号 → g++ 必然编译失败
const BAD_CODE = [
  "#include <iostream>",
  "int main() {",
  '  std::cout << "hi" << std::endl;',
  "  return 0;",
].join("\n"); // 缺 }

// SEARCH/REPLACE 修复补丁：补上右大括号
const FIX_PATCH = [
  "<<<<<<< SEARCH",
  '  std::cout << "hi" << std::endl;',
  "  return 0;",
  "=======",
  '  std::cout << "hi" << std::endl;',
  "  return 0;",
  "}",
  ">>>>>>> REPLACE",
].join("\n");

// 锚点不存在的坏补丁：applySearchReplace 必失败（模拟主脑反复打错补丁的死循环）
const BAD_PATCH = [
  "<<<<<<< SEARCH",
  "int totally_missing = 999;",
  "=======",
  "int x = 1;",
  ">>>>>>> REPLACE",
].join("\n");

vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => false,
  requestPermission: async () => "denied",
  sendNotification: () => {},
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    writeCode: async (_root: string, code: string) => {
      FILES["src/main.cpp"] = code;
      return {
        entryPath: "src/main.cpp",
        files: [{ path: "src/main.cpp", bytes: code.length }],
        backup: null,
        selfUpdate: false,
        fixes: [],
      };
    },
    startBuild: async (_root: string, _type: string) => {
      buildCallCount += 1;
      if (failBuildCalls.includes(buildCallCount)) {
        throw new Error("g++: error: src/main.cpp:5:1: error: expected ';' before '}' token");
      }
      return { buildId: `build-${buildCallCount}` };
    },
    applySearchReplace: async (_root: string, path: string, patchText: string) => {
      const { applyPatchText } = await import("../src/stores/patchProtocol");
      const r = applyPatchText(FILES[path] ?? "", patchText);
      if (r.ok) FILES[path] = r.newCode;
      return { ok: r.ok, newCode: r.newCode, applied: r.applied, failures: r.failures };
    },
    analyzeProject: async () => ({
      files: [{ path: "src/main.cpp", bytes: FILES["src/main.cpp"].length }],
      totalBytes: FILES["src/main.cpp"].length,
    }),
    readProjectFiles: async (_root: string, paths: string[]) => ({
      files: paths
        .filter((p) => FILES[p] !== undefined)
        .map((p) => ({ path: p, code: FILES[p], bytes: FILES[p].length })),
      truncated: false,
    }),
    syntaxCheck: async () => ({ ok: true, checked: 1, files: [], errors: [], duration_ms: 1 }),
    chatWithTools: async () => ({ ok: true, content: "", tool_calls: [], model: "fake-model" }),
    appendHistoryLog: async () => ({ ok: true }),
  },
}));

import { runBrainProtocol } from "../src/stores/brainProtocol";
import { useGuardianStore } from "../src/stores/guardian";
import { useLogStore } from "../src/stores/log";
import { toolSchemasForModel } from "../src/stores/toolRegistry";

const ROOT = "D:/proj";
const CTX = { root: ROOT, language: "cpp" as const };

beforeEach(() => {
  setActivePinia(createPinia());
  FILES["src/main.cpp"] =
    "#include <iostream>\nint main() {\n  std::cout << \"ok\" << std::endl;\n  return 0;\n}\n";
  buildCallCount = 0;
  failBuildCalls = [];
});

describe("主脑协议闭环 · ① 正常修复（写错 → 编译失败 → 补丁 → 编译成功 → finish）", () => {
  it("整条协议按序执行，编译先败后成，最终 finish 成功", async () => {
    // 只让第 1 次编译失败：write_file 写错 → compile#1 失败 → apply_patch 修复 → compile#2 成功
    failBuildCalls = [1];
    const plan: BrainAction[] = [
      { type: "write_file", code: BAD_CODE },
      { type: "compile" },
      { type: "apply_patch", patch: FIX_PATCH },
      { type: "compile" },
      { type: "finish", summary: "修复完成" },
    ];
    const r = await runBrainProtocol(plan, CTX);

    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("finish");
    expect(r.phase).toBe("success");
    expect(r.compileAttempts).toBe(2);
    expect(r.compileFailures).toBe(1);
    expect(r.tripped).toBe(false);

    // 协议事件顺序（= 前端日志写入顺序）
    expect(r.events.map((e) => e.action)).toEqual([
      "write_file",
      "compile",
      "apply_patch",
      "compile",
      "finish",
    ]);
    expect(r.events.map((e) => e.level)).toEqual(["ok", "err", "ok", "ok", "ok"]);
    // 状态切换序列
    expect(r.events.map((e) => e.phase)).toEqual(["writing", "failed", "patching", "success", "success"]);

    // 工具执行轨迹：compile#1 失败、compile#2 成功
    expect(r.steps).toHaveLength(5);
    expect(r.steps[0].action).toBe("write_file");
    expect(r.steps[0].result.ok).toBe(true);
    expect(r.steps[1].action).toBe("compile");
    expect(r.steps[1].result.ok).toBe(false);
    expect(r.steps[3].action).toBe("compile");
    expect(r.steps[3].result.ok).toBe(true);
    expect(r.steps[4].action).toBe("finish");
    expect((r.steps[4].result.data as { summary: string }).summary).toBe("修复完成");

    // 真实落盘：补丁已修复源码（补上右大括号）
    expect(FILES["src/main.cpp"].trim().endsWith("}")).toBe(true);
  });
});

describe("主脑协议闭环 · ② 前端日志顺序与状态切换完全符合预期", () => {
  it("补丁失败后主脑换锚点重试：日志序列逐条对应，状态按 writing→failed→patching→success 演进", async () => {
    failBuildCalls = [1]; // 仅首次编译失败
    const plan: BrainAction[] = [
      { type: "write_file", code: BAD_CODE },
      { type: "compile" }, // 失败
      { type: "apply_patch", patch: BAD_PATCH }, // 锚点不存在 → 失败
      { type: "apply_patch", patch: FIX_PATCH }, // 换锚点 → 成功
      { type: "compile" }, // 成功
      { type: "finish", summary: "done" },
    ];
    const r = await runBrainProtocol(plan, CTX);
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("finish");

    // 前端日志写入顺序（useLogStore.entries 即前端「接收到的日志」）
    const log = useLogStore();
    expect(log.entries.map((e) => e.tag)).toEqual([
      "AGENT",
      "AGENT",
      "AGENT",
      "AGENT",
      "AGENT",
      "AGENT",
    ]);
    expect(log.entries.map((e) => e.text)).toEqual(r.events.map((e) => e.text));

    // 协议事件顺序：write_file → compile(fail) → apply_patch(fail) → apply_patch(ok) → compile(ok) → finish
    expect(r.events.map((e) => e.action)).toEqual([
      "write_file",
      "compile",
      "apply_patch",
      "apply_patch",
      "compile",
      "finish",
    ]);
    expect(r.events.map((e) => e.level)).toEqual(["ok", "err", "err", "ok", "ok", "ok"]);
    // 状态切换序列完全符合预期
    expect(r.events.map((e) => e.phase)).toEqual([
      "writing",
      "failed",
      "patching",
      "patching",
      "success",
      "success",
    ]);
    // 关键日志文案按序出现
    const texts = log.entries.map((e) => e.text).join("\n");
    expect(texts).toContain("主脑写入源码");
    expect(texts).toContain("编译失败");
    expect(texts).toContain("主脑补丁失败");
    expect(texts).toContain("主脑补丁已应用");
    expect(texts).toContain("编译通过");
    expect(texts).toContain("主脑完成");
  });
});

describe("主脑协议闭环 · ③ 死循环时 Guardian 熔断器正确拦截", () => {
  it("主脑反复『写错 → 编译失败 → 打坏补丁』：连续 2 次编译失败即熔断，第 3 轮被拦截", async () => {
    failBuildCalls = [1, 2, 3]; // 编译恒失败：主脑陷入死循环
    const plan: BrainAction[] = [
      { type: "write_file", code: BAD_CODE },
      { type: "compile" }, // 失败 #1
      { type: "apply_patch", patch: BAD_PATCH }, // 不修复
      { type: "compile" }, // 失败 #2 → Guardian 熔断
      { type: "apply_patch", patch: BAD_PATCH }, // 应被拦截
      { type: "compile" }, // 应被拦截
    ];
    const r = await runBrainProtocol(plan, CTX);

    // Guardian 熔断生效
    const guardian = useGuardianStore();
    expect(guardian.tripped).toBe(true);
    expect(r.tripped).toBe(true);
    expect(r.stopReason).toBe("guardian_tripped");
    expect(r.tripReason).toContain("连续");
    expect(r.compileFailures).toBe(2);

    // 死循环被拦截：只执行了 2 次 compile + 1 次 apply_patch（第 2 次 compile 失败即熔断，
    // 计划里第 5 步的 apply_patch 与第 6 步的 compile 都被熔断拦截，未执行）
    expect(r.steps).toHaveLength(4);
    expect(r.steps.filter((s) => s.action === "compile")).toHaveLength(2);
    expect(r.steps.filter((s) => s.action === "apply_patch")).toHaveLength(1);

    // 前端收到 GUARDIAN 熔断日志，且为协议事件流的最后一条
    const log = useLogStore();
    const guardianLogs = log.entries.filter((e) => e.tag === "GUARDIAN");
    expect(guardianLogs.length).toBeGreaterThan(0);
    expect(guardianLogs.some((e) => e.text.includes("熔断"))).toBe(true);
    expect(r.events[r.events.length - 1].action).toBe("guardian");
    expect(r.events[r.events.length - 1].level).toBe("err");

    // 熔断后不再有新事件（协议被打断）
    expect(r.events.some((e) => e.action === "finish")).toBe(false);
  });
});

describe("主脑协议闭环 · ④ 暴露给模型的工具 Schema 包含 write_file / compile", () => {
  it("toolSchemasForModel 下发 write_file（完整重写）与 compile（独立编译触发）", () => {
    const schemas = toolSchemasForModel();
    const names = schemas.map((s) => s.function.name);
    // 真实大模型在无约束时只会用 Schema 里存在的工具名；必须保证这两个动作可被精准调用
    expect(names).toContain("write_file");
    expect(names).toContain("compile");
    // 完整重写工具：code 为必填参数
    const write = schemas.find((s) => s.function.name === "write_file")!;
    expect(write.function.parameters.required).toContain("code");
    expect(write.function.parameters.properties.code.type).toBe("string");
    // 独立编译工具：type/outputDir 可选（缺省按语言推导）
    const compile = schemas.find((s) => s.function.name === "compile")!;
    expect(compile.function.description).toMatch(/buildId|构建/i);
    // 旧工具仍保留（兼容既有流程）；ask_user 已接入澄清 UI，正常下发
    expect(names).toContain("apply_patch");
    expect(names).toContain("ask_user");
    const ask = schemas.find((s) => s.function.name === "ask_user")!;
    expect(ask.function.parameters.required).toContain("question");
    expect(ask.function.parameters.properties.options.type).toBe("array");
  });
});
