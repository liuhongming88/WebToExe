// 问题② · DevTerminal 工具闭环：generateWithTools 必须像专业模式一样
// 走 runModelToolLoop（expectBuild:true）+ toolRegistry，且通道打到开发者网关
// （devChatWithTools），循环失败时回退纯 API 流水线（generate）。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";

// ---- 可脚本化的运行控制 ----
const LOOP = vi.hoisted(() => ({
  result: null as { ok: boolean; stopReason: string; content: string; steps: unknown[] } | null,
  opts: null as Record<string, unknown> | null,
}));
const DEV_CHAT = vi.hoisted(() => vi.fn(async () => ({ ok: true, content: "", tool_calls: [], model: "dev-gw" })));
const GENERATE_FALLBACK = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../src/stores/toolLoop", () => ({
  runModelToolLoop: async (opts: Record<string, unknown>) => {
    LOOP.opts = opts;
    return (
      LOOP.result ?? { ok: true, stopReason: "final", content: "完成", steps: [] }
    );
  },
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    devChatWithTools: DEV_CHAT,
    prepareProjectSrc: async () => {},
    readProjectFiles: async (_root: string, paths: string[]) => ({
      files: paths.map((p) => ({ path: p, code: "int main(){return 0;}", bytes: 20 })),
      truncated: false,
    }),
  },
}));

vi.mock("../src/api/events", () => ({
  onDevStream: async () => () => {},
  onDevFallback: async () => () => {},
  onDevWarn: async () => () => {},
}));

vi.mock("../src/stores/project", () => ({
  useProjectStore: () => ({
    root: "D:/proj",
    autoCreated: false,
    ensureAuto: async () => true,
  }),
}));

vi.mock("../src/stores/skills", () => ({
  useSkillsStore: () => ({ language: "cpp", current: "cpp", detected: "cpp" }),
}));

const BUILD = vi.hoisted(() => ({
  done: { ok: true, code: "ok", error: null as string | null, auditDir: "" },
  stage: "idle",
  startError: "",
  start: vi.fn(async () => {}),
}));
vi.mock("../src/stores/build", () => ({
  useBuildStore: () => ({
    get done() {
      return BUILD.done;
    },
    get stage() {
      return BUILD.stage;
    },
    get busy() {
      return false;
    },
    get startError() {
      return BUILD.startError;
    },
    start: BUILD.start,
  }),
}));

vi.mock("../src/stores/preview", () => ({
  usePreviewStore: () => ({ set: vi.fn() }),
}));

vi.mock("../src/stores/toast", () => ({
  useToastStore: () => ({ push: vi.fn() }),
  notifyLocalGatewayOffline: vi.fn(),
}));

vi.mock("../src/stores/usage", () => ({
  useUsageStore: () => ({ recordCall: vi.fn() }),
}));

vi.mock("../src/stores/requirement", () => ({
  useRequirementStore: () => ({
    analyze: async () => {},
    promptBlock: "",
  }),
  isAnalyzeIntent: (t: string) => /分析|检查代码|解释原理/.test(t),
}));

// 真实 store（Pinia），用于替换 generate 为 spy 以断言回退
import { useDevmodeStore } from "../src/stores/devmode";

describe("generateWithTools · DevTerminal 工具闭环（问题②）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    LOOP.result = null;
    LOOP.opts = null;
    DEV_CHAT.mockClear();
    BUILD.start.mockClear();
    BUILD.done = { ok: true, code: "ok", error: null, auditDir: "" };
    BUILD.startError = "";
    GENERATE_FALLBACK.mockClear();
  });

  it("以 expectBuild:true 调 runModelToolLoop，并把 chat 接到开发者网关", async () => {
    const store = useDevmodeStore();
    // 工具闭环成功：write_file + compile + finish
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "完成",
      steps: [
        {
          turn: 1,
          call: { name: "write_file", args: { code: "int main(){return 0;}" } },
          result: { ok: true, data: { entryPath: "src/main.cpp" } },
        },
        {
          turn: 1,
          call: { name: "compile", args: {} },
          result: { ok: true, data: { buildId: "b1" } },
        },
      ],
    };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(true);
    // expectBuild 必须为 true（write 后未 compile 会自动推进，绝不提前收尾）
    expect(LOOP.opts?.expectBuild).toBe(true);
    expect(LOOP.opts?.root).toBe("D:/proj");
    // chat 必须打到开发者网关（不是 API 兜底通道）
    const chat = LOOP.opts?.chat as (m: unknown[], t: unknown[], mt?: number) => Promise<unknown>;
    await chat([{ role: "user", content: "hi" }], [{ type: "function" }], 8192);
    expect(DEV_CHAT).toHaveBeenCalledTimes(1);
    // 工具闭环成功 → 走 build store 做有跟踪的可见构建
    expect(BUILD.start).toHaveBeenCalledTimes(1);
  });

  it("循环失败时回退纯 API 流水线（generate）", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: false, stopReason: "tool_error", content: "无法自动完成构建", steps: [] };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).toHaveBeenCalledTimes(1);
  });

  it("分析类意图直接走 generate（不需要工具）", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    const ok = await store.generateWithTools("分析这个项目的代码");
    expect(ok).toBe(true);
    expect(GENERATE_FALLBACK).toHaveBeenCalledTimes(1);
    expect(LOOP.opts).toBeNull(); // 不启动工具循环
  });
});
