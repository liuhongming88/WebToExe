// 问题② · DevTerminal 工具闭环：generateWithTools 必须像专业模式一样
// 走 runModelToolLoop（expectBuild:true）+ toolRegistry，且通道打到开发者网关
// （devChatWithTools），循环失败时回退纯 API 流水线（generate）。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";

// ---- 可脚本化的运行控制 ----
const LOOP = vi.hoisted(() => ({
  result: null as { ok: boolean; stopReason: string; content: string; steps: unknown[] } | null,
  opts: null as Record<string, unknown> | null,
  /** 每次工具循环调用记录一次（队列排空断言用） */
  calls: [] as string[],
  /** 模拟本轮真实执行造成的环境变化（如复修后出现产物） */
  afterCall: null as ((callCount: number) => void) | null,
}));
const DEV_CHAT = vi.hoisted(() => vi.fn(async () => ({ ok: true, content: "", tool_calls: [], model: "dev-gw" })));
const ROUTE_INTENT = vi.hoisted(() => vi.fn(async () => null));
const GENERATE_FALLBACK = vi.hoisted(() => vi.fn(async () => {}));
/** 纯 API 流水线 / 纯聊天的模型请求（记录 prompt，断言失败上下文注入） */
const GENERATE_CODE = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, code: "", text: "这是纯聊天回复", model: "dev-gw", note: "" })),
);
const READ_ALL = vi.hoisted(() =>
  vi.fn(async (_root: string) => ({
    files: [{ path: "app/src/main.ts", code: "export const ok = true;", bytes: 24 }],
    truncated: false,
  })),
);
const PROBE_ROOT = vi.hoisted(() =>
  vi.fn(async (_root: string) => ({
    looksLikeInstallDir: false,
    sourceFiles: 1,
    topEntries: 2,
    reason: "",
  })),
);
const EXECUTE_TOOL = vi.hoisted(() => vi.fn());

vi.mock("../src/stores/toolLoop", async (importOriginal) => {
  // 保留真实纯函数（DESKTOP_LOOP_PROMPT / circuitBreakerAdvice 等），
  // 只把两个执行器替换成可断言的记录桩。
  const actual = await importOriginal<typeof import("../src/stores/toolLoop")>();
  // L6 编排：devmode 主流程走 runOrchestratedLoop（内部按计划驱动 runModelToolLoop）。
  // 此处统一记录 LOOP.opts（基础 opts 含 expectBuild/root/chat/waitForBuild/askUser/history）
  // 并返回 LOOP.result，保持原断言语义（对基础 opts 断言 + 队列排空计数）。
  const record = async (opts: Record<string, unknown>) => {
    LOOP.opts = opts;
    LOOP.calls.push(String(opts.user ?? ""));
    LOOP.afterCall?.(LOOP.calls.length);
    return (
      LOOP.result ?? { ok: true, stopReason: "final", content: "完成", steps: [] }
    );
  };
  return {
    ...actual,
    runModelToolLoop: record,
    runOrchestratedLoop: record,
  };
});

vi.mock("../src/stores/toolRegistry", () => ({
  executeTool: EXECUTE_TOOL,
}));

const ARTIFACTS = vi.hoisted(() => ({
  list: [{ name: "app.exe", path: "D:/proj/dist/app.exe", bytes: 1024, modifiedMs: 1 }] as Array<{
    name: string;
    path: string;
    bytes: number;
    modifiedMs: number;
  }>,
}));

/** prepare_project_src 返回值（清理掉的残留源码数） */
const CLEANED = vi.hoisted(() => ({ n: 0 }));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    devChatWithTools: DEV_CHAT,
    routeIntent: ROUTE_INTENT,
    prepareProjectSrc: async () => ({ removed: CLEANED.n, entry: null }),
    generateDevCode: GENERATE_CODE,
    readProjectSourcesAll: READ_ALL,
    probeProjectRoot: PROBE_ROOT,
    readProjectFiles: async (_root: string, paths: string[]) => ({
      files: paths.map((p) => ({ path: p, code: "int main(){return 0;}", bytes: 20 })),
      truncated: false,
    }),
    listArtifacts: async () => ARTIFACTS.list,
    runExeProbe: async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: "hi",
      stderr: "",
      durationMs: 20,
      interactive: false,
      inputSent: false,
      instantExit: false,
      pid: 1,
    }),
    // V9.0 最小挂机：mock 需提供（devmode 走 runTrackedBuild 时 fire-and-forget 调用）
    traySetBusy: async () => {},
    notifyDone: async () => {},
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
    // 分析类请求会先做目录体检：给一个通过的结果，避免被体检闸门提前拦下
    probe: async () => ({ looksLikeInstallDir: false, sourceFiles: 1, topEntries: 2, reason: "" }),
  }),
}));

vi.mock("../src/stores/skills", () => ({
  useSkillsStore: () => ({ language: "cpp", current: "cpp", detected: "cpp", list: [], contents: {} }),
  // verify/devmode 已改用 detectCodeLanguage 嗅探源码语言，mock 需同步提供同语义桩
  detectCodeLanguage: (code: string) => {
    const s = String(code ?? "").toLowerCase();
    if (s.includes("#include") || s.includes("int main(") || s.includes("std::cout")) return "cpp";
    if (s.includes("<!doctype") || s.includes("<html") || s.includes("<body")) return "html";
    if (/^\s*def /m.test(s) || s.includes("print(")) return "python";
    return null;
  },
}));

const BUILD = vi.hoisted(() => ({
  done: { buildId: "b1", ok: true, code: "ok", error: null as string | null, durationMs: 1, outputPath: "D:/proj/dist/app.exe", auditDir: "" },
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
  isNoSourceBuild: () => false,
  NO_SOURCE_TOAST_TEXT: "主脑，当前目录是空的，请先生成代码哦~",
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

vi.mock("../src/stores/requirement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/stores/requirement")>();
  return {
    ...actual,
    useRequirementStore: () => ({
      analyze: async () => {},
      promptBlock: "",
    }),
    isAnalyzeIntent: (t: string) => /分析|检查代码|解释原理/.test(t),
    isChatOnlyIntent: (t: string) => t.replace(/\s+/g, "").length > 100 && !/写|生成|运行/.test(t),
    classifyUserIntent: (t: string) => {
      if (/^(请|帮我)?\s*(重新|再次|再)?\s*(编译|构建|打包)/.test(t) || /^把当前项目.*(编译|构建|打包)/.test(t)) return "BUILD";
      if (/分析|检查代码|解释原理/.test(t)) return "ANALYZE";
      if (/修复|修改|优化|重构/.test(t)) return "MODIFY";
      if (/写|做|实现|开发|生成|创建/.test(t)) return "CREATE";
      return "CHAT";
    },
    MODEL_FALLBACK_RULE: "",
  };
});

// 真实 store（Pinia），用于替换 generate 为 spy 以断言回退
import { extractDevAnalysisTarget, useDevmodeStore } from "../src/stores/devmode";
import { useTaskQueueStore } from "../src/stores/taskQueue";
import { createTaskRun } from "../src/stores/taskGraph";

describe("generateWithTools · DevTerminal 工具闭环（问题②）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    LOOP.result = null;
    LOOP.opts = null;
    DEV_CHAT.mockClear();
    ROUTE_INTENT.mockClear();
    BUILD.start.mockClear();
    BUILD.done = { buildId: "b1", ok: true, code: "ok", error: null, durationMs: 1, outputPath: "D:/proj/dist/app.exe", auditDir: "" };
    BUILD.startError = "";
    EXECUTE_TOOL.mockReset();
    EXECUTE_TOOL.mockImplementation(async (
      _call: unknown,
      ctx: { root: string; waitForBuild: (root: string, type: string) => Promise<{ ok: boolean }> },
    ) => {
      const done = await ctx.waitForBuild(ctx.root, "cpp17");
      return done.ok
        ? { ok: true, tool: "compile", data: done, elapsedMs: 1 }
        : { ok: false, tool: "compile", error: { code: "EXEC_FAILED", message: "构建失败" }, elapsedMs: 1 };
    });
    GENERATE_FALLBACK.mockClear();
    GENERATE_CODE.mockClear();
    READ_ALL.mockClear();
    PROBE_ROOT.mockClear();
    ARTIFACTS.list = [{ name: "app.exe", path: "D:/proj/dist/app.exe", bytes: 1024, modifiedMs: 1 }];
    CLEANED.n = 0;
    LOOP.calls.length = 0;
    LOOP.afterCall = null;
  });

  it("复用总控 Intent IR，不在工具闭环前重复请求副脑", async () => {
    const store = useDevmodeStore();
    const ok = await store.generateWithTools("写一个 Hello World", {
      brainHint: {
        intent_type: "code",
        action: "create",
        target: "hello",
        domain: "tool",
        features: ["显示问候语"],
        constraints: ["保持单文件"],
        goal: "生成一个问候程序",
        confidence: 92,
        source: "brain",
      },
    });
    expect(ok).toBe(true);
    expect(ROUTE_INTENT).not.toHaveBeenCalled();
    const prompt = String(LOOP.opts?.user ?? "");
    expect(prompt).toContain("目标：生成一个问候程序");
    expect(prompt).toContain("功能点：显示问候语");
    expect(prompt).toContain("约束：保持单文件");
  });

  it("附加项目目录的分析请求直接读源码，不进资源管理器 / 桌面截图", async () => {
    const store = useDevmodeStore();
    const operate = vi.spyOn(store, "operate").mockImplementation(async () => true);
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    const req = [
      "分析一下当前项目",
      "",
      "【本次操作目标】",
      "- 项目目录：D:\\WebToExe 工业级多智能体工作台",
      "（本次请求只针对上述目标；不要改动左侧「新建项目」里的当前构建项目）",
    ].join("\n");
    expect(extractDevAnalysisTarget(req)).toEqual({
      kind: "dir",
      path: "D:\\WebToExe 工业级多智能体工作台",
    });
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "基于实际源码，本项目的入口、状态管理与构建链路如下，且各部分职责清晰。",
      steps: [
        {
          turn: 1,
          call: { name: "read_file", args: { path: "app/src/main.ts" } },
          result: { ok: true, data: { path: "app/src/main.ts", code: "export const ok = true;" } },
        },
      ],
    };
    const ok = await store.generateWithTools(req);
    expect(ok).toBe(true);
    expect(operate).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(PROBE_ROOT).toHaveBeenCalledWith("D:\\WebToExe 工业级多智能体工作台");
    expect(PROBE_ROOT).not.toHaveBeenCalledWith("D:/proj");
    expect(LOOP.opts?.root).toBe("D:\\WebToExe 工业级多智能体工作台");
    expect(LOOP.opts?.rootLocked).toBe(true);
    expect(LOOP.opts?.expectBuild).toBe(false);
    expect(LOOP.opts?.pluginInstall).toBe(false);
    expect(Array.from(LOOP.opts?.allowedTools as Set<string>)).toEqual([
      "list_dir", "read_file", "grep", "probe_command", "finish",
    ]);
  });

  it("分析没有真实读取证据时明确失败，绝不回退纯文本生成", async () => {
    const store = useDevmodeStore();
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "我已经完成分析，项目架构合理，没有发现明显问题。",
      steps: [],
    };
    const ok = await store.generateWithTools("分析一下当前项目");
    expect(ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("未产生有效"))).toBe(true);
  });

  it("分析上下文读取附加目标目录，而不是左侧当前构建项目", async () => {
    const store = useDevmodeStore();
    const target = "D:\\WebToExe 工业级多智能体工作台";
    const req = [
      "分析一下当前项目",
      "",
      "【本次操作目标】",
      `- 项目目录：${target}`,
      "（本次请求只针对上述目标；不要改动左侧「新建项目」里的当前构建项目）",
    ].join("\n");
    await store.generate(req);
    expect(PROBE_ROOT).toHaveBeenCalledWith(target);
    expect(READ_ALL).toHaveBeenCalledWith(target);
    expect(READ_ALL).not.toHaveBeenCalledWith("D:/proj");
    expect(store.lines.some((l) => l.text.includes("已直接读取本次操作目标"))).toBe(true);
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
          result: { ok: true, data: { buildId: "b1", ok: true, durationMs: 1, outputPath: "D:/proj/dist/app.exe" } },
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
    // 工具循环内已经得到真实 BuildDone，结束后绝不重复 build.start
    expect(BUILD.start).not.toHaveBeenCalled();
    expect(LOOP.opts?.waitForBuild).toEqual(expect.any(Function));
  });

  it("循环失败时回退纯 API 流水线（generate）", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: false, stopReason: "tool_error", content: "无法自动完成构建", steps: [] };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).toHaveBeenCalledTimes(1);
  });

  it("删除文件意图 + 工具闭环失败 → 封杀回退（不回退 generate，报 TASK_UNSUPPORTED）", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: false, stopReason: "plan_failed", content: "步骤执行失败", steps: [] };
    const ok = await store.generateWithTools("删除文件 C:\\proj\\junk.dat");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("TASK_UNSUPPORTED"))).toBe(true);
  });

  it("移动文件意图 + 工具闭环失败 → 同样封杀回退", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: false, stopReason: "plan_failed", content: "步骤执行失败", steps: [] };
    const ok = await store.generateWithTools("移动文件 D:\\proj\\a.txt 到 D:\\proj\\b.txt");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("TASK_UNSUPPORTED"))).toBe(true);
  });

  it("清理残留源码后提示已备份到 .wte-backup", async () => {
    const store = useDevmodeStore();
    CLEANED.n = 3;
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    await store.generateWithTools("写一个 Hello World");
    expect(store.lines.some((l) => l.text.includes(".wte-backup") && l.text.includes("3"))).toBe(true);
  });

  it("产物验收未通过（dist 无产物）→ 不得宣称成功", async () => {
    const store = useDevmodeStore();
    ARTIFACTS.list = [];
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
          result: { ok: true, data: { buildId: "b1", ok: true, durationMs: 1, outputPath: "D:/proj/dist/app.exe" } },
        },
      ],
    };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);
    expect(store.lines.some((l) => l.text.includes("产物验收未通过"))).toBe(true);
  });

  it("模型不支持 Tool Calling（no_tool_calling）→ 自动降级到代码块流水线", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = {
      ok: false,
      stopReason: "no_tool_calling",
      content: "当前模型/网关未返回 tool_calls（可能不支持 Function Calling）",
      steps: [],
    };
    const ok = await store.generateWithTools("写一个 Hello World 并编译");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).toHaveBeenCalledTimes(1);
    expect(store.lines.some((l) => l.text.includes("不支持 Function Calling"))).toBe(true);
  });

  it("复杂需求（显式枚举）→ 拆解成计划步骤并注入模型提示", async () => {
    const store = useDevmodeStore();
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    await store.generateWithTools(`做一个记账软件：
1. 支持新增收支记录
2. 支持按月统计汇总
3. 支持导出 CSV 报表`);
    expect(LOOP.opts?.initialPlan?.steps.map((s) => s.title)).toEqual([
      "支持新增收支记录",
      "支持按月统计汇总",
      "支持导出 CSV 报表",
    ]);
    expect(String(LOOP.opts?.user)).toContain("【任务拆解（按顺序完成，禁止跳步）】");
    expect(store.lines.some((l) => l.text.includes("复杂需求已拆解为 3 步"))).toBe(true);
  });

  it("自然语序复合需求同样播种 initialPlan 并进入编排循环", async () => {
    const store = useDevmodeStore();
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    await store.generateWithTools("先修复编译错误，再把界面改成深色，最后打包成 exe");
    const steps = LOOP.opts?.initialPlan?.steps ?? [];
    expect(steps).toHaveLength(3);
    expect(steps[0].title).toContain("修复编译错误");
    expect(steps[1].title).toContain("深色");
    expect(steps[2].title).toContain("打包");
    expect(steps.map((s) => s.status)).toEqual(["doing", "pending", "pending"]);
    expect(LOOP.calls).toHaveLength(1);
    expect(String(LOOP.opts?.user)).toContain("【任务拆解（按顺序完成，禁止跳步）】");
  });

  it("意图验收不符后应携带失败详情再次执行并重新验收", async () => {
    const store = useDevmodeStore();
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    ARTIFACTS.list = [];
    LOOP.afterCall = (callCount) => {
      if (callCount === 2) {
        ARTIFACTS.list = [{ name: "app.exe", path: "D:/proj/dist/app.exe", bytes: 1024, modifiedMs: 2 }];
      }
    };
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
          result: { ok: true, data: { buildId: "b1", ok: true, durationMs: 1, outputPath: "D:/proj/dist/app.exe" } },
        },
      ],
    };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(true);
    expect(LOOP.calls).toHaveLength(2);
    expect(LOOP.calls[0]).not.toContain("自动复修");
    expect(LOOP.calls[1]).toContain("【首次验收失败 · 自动复修】");
    expect(LOOP.calls[1]).toContain("dist 下找不到任何产物文件");
    expect(generate).not.toHaveBeenCalled();
  });

  it("自动复修后仍未通过验收则诚实失败，且最多两轮", async () => {
    const store = useDevmodeStore();
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    ARTIFACTS.list = [];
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
          result: { ok: true, data: { buildId: "b1", ok: true, durationMs: 1, outputPath: "D:/proj/dist/app.exe" } },
        },
      ],
    };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);
    expect(LOOP.calls).toHaveLength(2);
    expect(generate).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("产物验收未通过（自动复修后）"))).toBe(true);
  });

  it("首次验收后用户已取消则不再自动复修", async () => {
    const store = useDevmodeStore();
    ARTIFACTS.list = [];
    LOOP.afterCall = () => {
      useTaskQueueStore().cancelRequested = true;
    };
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
          result: { ok: true, data: { buildId: "b1", ok: true, durationMs: 1, outputPath: "D:/proj/dist/app.exe" } },
        },
      ],
    };
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);
    expect(LOOP.calls).toHaveLength(1);
    expect(store.lines.some((l) => l.text.includes("不再进入自动复修"))).toBe(true);
  });

  it("普通一句话需求不拆解（不塞假计划）", async () => {
    const store = useDevmodeStore();
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    await store.generateWithTools("写一个贪吃蛇小游戏");
    expect(LOOP.opts?.initialPlan).toBeUndefined();
    expect(String(LOOP.opts?.user)).not.toContain("【任务拆解");
  });

  it("忙时新需求入队而不是丢弃，并在结束后串行执行", async () => {
    const store = useDevmodeStore();
    const q = useTaskQueueStore();
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    // 模拟「正在执行」：直接占用 busy
    store.busy = true;
    const accepted = await store.generateWithTools("写第二个任务");
    expect(accepted).toBe(true);
    expect(q.pending.map((t) => t.prompt)).toEqual(["写第二个任务"]);
    expect(store.lines.some((l) => l.text.includes("[QUEUE]"))).toBe(true);
    // 释放后可排空
    store.busy = false;
    const callsBefore = LOOP.calls.length;
    await store.drainQueue();
    expect(LOOP.calls.length).toBeGreaterThan(callsBefore);
    expect(q.pending).toHaveLength(0);
  });

  it("取消：不降级到代码块流水线，也不重复构建", async () => {
    const store = useDevmodeStore();
    vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: false, stopReason: "canceled", content: "任务已被用户取消", steps: [] };
    const ok = await store.generateWithTools("写个 Hello");
    expect(ok).toBe(false);
    expect(GENERATE_FALLBACK).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("任务已按你的要求取消"))).toBe(true);
  });

  it("续跑：把中断任务的原需求与摘要交回模型", async () => {
    const store = useDevmodeStore();
    const q = useTaskQueueStore();
    q.enqueue("写一个记账软件");
    const t = q.next()!;
    q.finish(t.id, { ok: false, canceled: true, summary: "已写入 src/main.cpp" });
    LOOP.result = { ok: true, stopReason: "final", content: "完成", steps: [] };
    const ok = await store.resumeLast();
    expect(ok).toBe(true);
    expect(String(LOOP.opts?.user)).toContain("【续跑】");
    expect(String(LOOP.opts?.user)).toContain("已写入 src/main.cpp");
    expect(q.buildResumePrompt()).toBeNull();
  });

  it("没有可续跑任务时给出提示且不执行", async () => {
    const store = useDevmodeStore();
    const before = LOOP.calls.length;
    const ok = await store.resumeLast();
    expect(ok).toBe(false);
    expect(LOOP.calls.length).toBe(before);
    expect(store.lines.some((l) => l.text.includes("没有可续跑的任务"))).toBe(true);
  });

  it("普通分析类意图同样走只读工具闭环", async () => {
    const store = useDevmodeStore();
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "真实源码显示项目入口清晰，状态集中管理，构建链路完整且易于维护。",
      steps: [{
        turn: 1,
        call: { name: "list_dir", args: {} },
        result: { ok: true, data: { files: [{ path: "src/main.cpp", bytes: 20 }] } },
      }],
    };
    const ok = await store.generateWithTools("分析这个项目的代码");
    expect(ok).toBe(true);
    expect(generate).not.toHaveBeenCalled();
    expect(LOOP.opts?.root).toBe("D:/proj");
    expect(LOOP.opts?.rootLocked).toBe(true);
  });

  it("问「上次失败」时，只读分析输入拿到持久化的原需求与真实失败原因", async () => {
    const q = useTaskQueueStore();
    q.recordFailure({
      prompt: "写一个计算器并编译",
      reason: "g++: fatal error: iostream: No such file or directory",
      summary: "已写入 src/main.cpp",
    });
    const store = useDevmodeStore();
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "上次失败的直接原因是构建环境缺少标准头文件，需要先检查编译器配置。",
      steps: [{
        turn: 1,
        call: { name: "read_file", args: { path: "src/main.cpp" } },
        result: { ok: true, data: { code: "#include <iostream>" } },
      }],
    };
    await store.generateWithTools("分析上次失败的原因");

    const prompt = String(LOOP.opts?.user ?? "");
    expect(prompt).toContain("最近一次失败任务");
    expect(prompt).toContain("写一个计算器并编译");
    expect(prompt).toContain("iostream: No such file or directory");
    expect(prompt).toContain("已写入 src/main.cpp");
    expect(GENERATE_CODE).not.toHaveBeenCalled();
  });

  it("无关的新任务不注入上次失败上下文", async () => {
    const q = useTaskQueueStore();
    q.recordFailure({ prompt: "写一个计算器并编译", reason: "构建失败：缺少头文件" });
    const store = useDevmodeStore();
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "真实源码显示项目结构完整，本次分析与上次构建失败没有关联。",
      steps: [{
        turn: 1,
        call: { name: "list_dir", args: {} },
        result: { ok: true, data: { files: [{ path: "src/main.cpp", bytes: 20 }] } },
      }],
    };
    await store.generateWithTools("分析这个项目的代码");

    const prompt = String(LOOP.opts?.user ?? "");
    expect(prompt).not.toContain("最近一次失败任务");
  });

  it("任务失败时把真实错误写入队列，供下次分析召回", async () => {
    // 工具循环声称成功，但没有可用的构建终态 → 平台判失败
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "写完了",
      steps: [{ call: { name: "write_file" }, result: { ok: true, data: { entryPath: "src/main.cpp" } } }],
    };
    const store = useDevmodeStore();
    const ok = await store.generateWithTools("写一个 Hello World");
    expect(ok).toBe(false);

    const block = useTaskQueueStore().failureContextBlock();
    expect(block).toContain("写一个 Hello World");
    expect(block).toContain("没有真实构建成功终态");
  });

  it("大段纯文本（CHAT_ONLY）只对话：不启动工具循环、不编译", async () => {
    const store = useDevmodeStore();
    const longText = "工具分级是本次设计的核心理念，".repeat(10);
    const ok = await store.generateWithTools(longText);
    expect(ok).toBe(true);
    expect(LOOP.opts).toBeNull();
    expect(BUILD.start).not.toHaveBeenCalled();
    expect(store.lines.some((l) => l.text.includes("意图判定：CHAT"))).toBe(true);
  });

  it("工具循环成功但没有 write_file 落盘 → 跳过编译（绝不调用编译器）", async () => {
    const store = useDevmodeStore();
    LOOP.result = { ok: true, stopReason: "final", content: "这只是一段解释", steps: [] };
    const ok = await store.generateWithTools("帮我做点事情");
    expect(ok).toBe(true);
    expect(BUILD.start).not.toHaveBeenCalled();
  });

  it("已有项目显式重新编译 → 直接构建，不要求本轮 write_file", async () => {
    const store = useDevmodeStore();
    const ok = await store.generateWithTools("重新编译当前项目");
    expect(ok).toBe(true);
    expect(EXECUTE_TOOL).toHaveBeenCalledTimes(1);
    expect(LOOP.opts).toBeNull();
    expect(BUILD.start).toHaveBeenCalledTimes(1);
  });

  it("后续工具循环会收到最近对话与执行摘要", async () => {
    const store = useDevmodeStore();
    await store.generateWithTools("你好");
    LOOP.result = { ok: true, stopReason: "final", content: "本轮仅说明", steps: [] };
    await store.generateWithTools("写一个 Hello World");
    const history = LOOP.opts?.history as Array<{ role: string; content: string }>;
    expect(history.some((m) => m.role === "user" && m.content === "你好")).toBe(true);
    expect(history.some((m) => m.role === "assistant" && m.content.includes("纯聊天回复"))).toBe(true);
  });

  it("会话历史最多保留 6 轮，且不会重复携带代码块", () => {
    const store = useDevmodeStore();
    for (let i = 0; i < 7; i++) {
      store.rememberTurn(`问题 ${i}`, `\`\`\`cpp\nint main(){return 0;}\n\`\`\`\n摘要 ${i}`);
    }
    expect(store.history).toHaveLength(12);
    expect(store.history[0].content).toBe("问题 1");
    expect(store.history.at(-1)?.content).toContain("摘要 6");
    expect(store.history.at(-1)?.content).not.toContain("int main");
  });

  it("askUser 挂起提问状态并返回 Promise，resolveAskUser 作答后清空", async () => {
    const store = useDevmodeStore();
    const p = store.askUser("用哪种语言？", ["C++", "Python"]);
    expect(store.askUserPending).toBe(true);
    expect(store.askUserQuestion).toBe("用哪种语言？");
    expect(store.askUserOptions).toEqual(["C++", "Python"]);
    store.resolveAskUser("C++");
    const resolved = await p;
    expect(resolved).toBe("C++");
    expect(store.askUserPending).toBe(false);
    expect(store.askUserQuestion).toBe("");
    expect(store.askUserOptions).toEqual([]);
  });

  it("resolveAskUser(null) 表示跳过，返回 null", async () => {
    const store = useDevmodeStore();
    const p = store.askUser("继续吗？");
    store.resolveAskUser(null);
    const resolved = await p;
    expect(resolved).toBeNull();
    expect(store.askUserPending).toBe(false);
  });

  it("clear() 时若有挂起提问，以 null  resolve 避免工具循环永久挂起", async () => {
    const store = useDevmodeStore();
    const p = store.askUser("继续吗？");
    store.clear();
    const resolved = await p;
    expect(resolved).toBeNull();
    expect(store.askUserPending).toBe(false);
  });

  it("工具循环注入了 askUser 回调", async () => {
    const store = useDevmodeStore();
    LOOP.result = { ok: true, stopReason: "final", content: "ok", steps: [] };
    await store.generateWithTools("写个 Hello");
    expect(LOOP.opts?.askUser).toEqual(expect.any(Function));
  });

  it("结构化分析使用隔离 history，返回真实证据且不自动排空外部队列", async () => {
    const store = useDevmodeStore();
    store.rememberTurn("旧聊天秘密", "旧 transcript 不应进入本步");
    const drain = vi.spyOn(store, "drainQueue").mockImplementation(async () => {});
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "真实源码表明入口、状态和构建职责清晰，本结论有文件读取证据支撑。",
      steps: [{
        turn: 1,
        call: { name: "read_file", args: { path: "src/main.cpp" } },
        result: { ok: true, data: { path: "src/main.cpp", code: "int main(){return 0;}" } },
      }],
    };
    const run = createTaskRun({
      id: "run-analysis",
      goal: "分析项目",
      sourceText: "分析当前项目",
      tasks: [{ id: "analysis", title: "分析源码", goal: "形成真实结论", action: "analyze" }],
      assignments: {
        analysis: { owner: "reviewer_agent", ownerLocked: true, allowedTools: ["read_file", "finish", "write_text"] },
      },
    });
    const outcome = await store.executeStructuredStep({ run, step: run.steps[0], handoffs: [] });

    expect(outcome.ok).toBe(true);
    expect(outcome.evidence).toEqual(["read_file src/main.cpp"]);
    expect(outcome.artifacts).toEqual([]);
    expect(LOOP.opts?.history).toEqual([]);
    expect(String(LOOP.opts?.user)).not.toContain("旧聊天秘密");
    expect(String(LOOP.opts?.user)).not.toContain("旧 transcript");
    expect(Array.from(LOOP.opts?.allowedTools as Set<string>)).toEqual(["read_file", "finish"]);
    expect(drain).not.toHaveBeenCalled();
    expect(store.lastTaskOutcome).toEqual(outcome);
  });

  it("结构化大屏只能通过真实写盘交棒，index.html 采用工具返回的归一化路径", async () => {
    const store = useDevmodeStore();
    const drain = vi.spyOn(store, "drainQueue").mockImplementation(async () => {});
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = {
      ok: true,
      stopReason: "final",
      content: "大屏已写入 src/index.html。",
      steps: [{
        turn: 1,
        call: { name: "write_text", args: { path: "index.html", content: "<html>真实内容</html>" } },
        result: { ok: true, data: { path: "src/index.html" } },
      }],
    };
    const run = createTaskRun({
      id: "run-dashboard",
      goal: "生成大屏",
      tasks: [{ id: "dashboard", title: "生成大屏", goal: "写入 HTML", action: "dashboard", outputs: ["index.html"] }],
    });
    const outcome = await store.executeStructuredStep({ run, step: run.steps[0], handoffs: [] });

    expect(outcome.ok).toBe(true);
    expect(outcome.artifacts).toEqual(["src/index.html"]);
    expect(LOOP.opts?.history).toEqual([]);
    expect(LOOP.opts?.expectBuild).toBe(false);
    expect(LOOP.opts?.rootLocked).toBe(true);
    expect(LOOP.opts?.disablePlanProtocol).toBe(true);
    expect(Array.from(LOOP.opts?.allowedTools as Set<string>)).toEqual([
      "list_dir", "read_file", "grep", "write_text", "finish",
    ]);
    expect(String(LOOP.opts?.user)).toContain("index.html");
    expect(generate).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
  });

  it("产物员工缺少 write_text 授权时执行前 blocked，模型和文件工具均不调用", async () => {
    const store = useDevmodeStore();
    const run = createTaskRun({
      id: "run-read-only-owner",
      goal: "生成报告",
      tasks: [{ id: "report", title: "生成报告", goal: "写入报告", action: "report", outputs: ["report.md"] }],
      assignments: {
        report: { owner: "reviewer_agent", ownerLocked: true, allowedTools: ["read_file", "finish"] },
      },
    });

    const outcome = await store.executeStructuredStep({ run, step: run.steps[0], handoffs: [] });
    expect(outcome.ok).toBe(false);
    expect(outcome.stopReason).toBe("blocked");
    expect(outcome.error).toContain("write_text");
    expect(LOOP.opts).toBeNull();
    expect(EXECUTE_TOOL).not.toHaveBeenCalled();
  });

  it("结构化步骤只有完成自述而没有真实产物时明确失败，绝不文本兜底", async () => {
    const store = useDevmodeStore();
    const generate = vi.spyOn(store, "generate").mockImplementation(GENERATE_FALLBACK);
    LOOP.result = { ok: true, stopReason: "final", content: "我已经生成完整报告和大屏。", steps: [] };
    const run = createTaskRun({
      id: "run-no-artifact",
      goal: "生成报告",
      tasks: [{ id: "report", title: "生成报告", goal: "写入报告", action: "report", outputs: ["report.md"] }],
    });
    const outcome = await store.executeStructuredStep({ run, step: run.steps[0], handoffs: [] });

    expect(outcome.ok).toBe(false);
    expect(outcome.stopReason).toBe("execution_failed");
    expect(outcome.artifacts).toBeUndefined();
    expect(outcome.summary).toBeUndefined();
    expect(generate).not.toHaveBeenCalled();
  });
});
