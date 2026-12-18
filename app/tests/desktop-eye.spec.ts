// V8.3 眼手增强 · 眼工具注册验证：模型可见性、分层、参数 schema、风险分级。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { executeTool, getTool, listTools, riskOfTool, toolSchemasForModel } from "../src/stores/toolRegistry";

describe("V8.3 眼工具（desktop_snapshot / desktop_find）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("两个眼工具都已注册且可用", () => {
    expect(getTool("desktop_snapshot")?.available).toBe(true);
    expect(getTool("desktop_find")?.available).toBe(true);
  });

  it("眼工具是 on-demand 分层（省提示词 token）", () => {
    expect(getTool("desktop_snapshot")?.tier).toBe("on-demand");
    expect(getTool("desktop_find")?.tier).toBe("on-demand");
  });

  it("眼工具是低风险（只读，无需审批）", () => {
    expect(riskOfTool("desktop_snapshot")).toBe("low");
    expect(riskOfTool("desktop_find")).toBe("low");
  });

  it("desktop_snapshot 有 app/skeleton 参数，desktop_find 有必填 name", () => {
    const snap = getTool("desktop_snapshot")!;
    expect(snap.args.app).toBeDefined();
    expect(snap.args.skeleton?.type).toBe("boolean");
    const find = getTool("desktop_find")!;
    expect(find.args.name?.required).toBe(true);
    expect(find.args.name?.type).toBe("string");
  });

  it("模型工具 schema 能拿到眼工具（模型可见）", () => {
    const names = toolSchemasForModel().map((s) => s.function.name);
    expect(names).toContain("desktop_snapshot");
    expect(names).toContain("desktop_find");
  });

  it("on-demand 摘要含眼工具一行描述", () => {
    const all = listTools().filter((t) => t.tier === "on-demand");
    expect(all.some((t) => t.name === "desktop_snapshot")).toBe(true);
  });
});

describe("V8.3 眼手增强 · 手工具（desktop_act）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("手工具已注册、可用、on-demand、高风险（过安全门）", () => {
    const act = getTool("desktop_act")!;
    expect(act.available).toBe(true);
    expect(act.tier).toBe("on-demand");
    expect(riskOfTool("desktop_act")).toBe("high");
  });

  it("desktop_act 有必填 ref/action，可选 text", () => {
    const act = getTool("desktop_act")!;
    expect(act.args.ref?.required).toBe(true);
    expect(act.args.action?.required).toBe(true);
    expect(act.args.text?.type).toBe("string");
  });

  it("手工具对模型可见", () => {
    const names = toolSchemasForModel().map((s) => s.function.name);
    expect(names).toContain("desktop_act");
  });

  it("非法 ref 被拒绝（BAD_ARGS）", async () => {
    const r = await executeTool({ name: "desktop_act", args: { ref: "not-a-ref", action: "click" } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });

  it("非法 action 被拒绝（BAD_ARGS）", async () => {
    const r = await executeTool({ name: "desktop_act", args: { ref: "@s8f3k2p9:e8", action: "explode" } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });
});

describe("V9.4 agent-desktop 蒸馏 · 模式动作/多窗口/钻取/等待", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("desktop_snapshot 带 windowId/rootRef 参数（消歧+钻取）", () => {
    const snap = getTool("desktop_snapshot")!;
    expect(snap.args.windowId?.type).toBe("number");
    expect(snap.args.rootRef?.type).toBe("string");
    expect(snap.description).toContain("AMBIGUOUS_TARGET");
  });

  it("desktop_act 支持 toggle/expand/collapse/select 与 waitMs", () => {
    const act = getTool("desktop_act")!;
    expect(act.args.waitMs?.type).toBe("number");
    for (const a of ["toggle", "expand", "collapse", "select"]) {
      expect(act.description).toContain(a);
    }
  });

  it("模式动作缺 ref 仍 BAD_ARGS；未知动作仍 BAD_ARGS", async () => {
    const r1 = await executeTool({ name: "desktop_act", args: { ref: "bad", action: "toggle" } }, {});
    expect(r1.error?.code).toBe("BAD_ARGS");
    const r2 = await executeTool({ name: "desktop_act", args: { ref: "@s8f3k2p9:e8", action: "teleport" } }, {});
    expect(r2.error?.code).toBe("BAD_ARGS");
  });

  it("闭环协议含模式动作映射与 windowId 消歧指令", async () => {
    const { DESKTOP_LOOP_PROMPT } = await import("../src/stores/toolLoop");
    expect(DESKTOP_LOOP_PROMPT).toContain("Toggle→toggle");
    expect(DESKTOP_LOOP_PROMPT).toContain("windowId");
    expect(DESKTOP_LOOP_PROMPT).toContain("waitMs");
  });
});

describe("V8.5 物理键鼠（desktop_pointer / desktop_input）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("都已注册、可用、on-demand", () => {
    for (const name of ["desktop_pointer", "desktop_input"]) {
      const t = getTool(name)!;
      expect(t.available).toBe(true);
      expect(t.tier).toBe("on-demand");
    }
  });

  it("坐标查询是低风险，物理输入是高风险（过安全门）", () => {
    expect(riskOfTool("desktop_pointer")).toBe("low");
    expect(riskOfTool("desktop_input")).toBe("high");
  });

  it("desktop_input 必填 action，并带坐标/文本/组合键参数", () => {
    const t = getTool("desktop_input")!;
    expect(t.args.action?.required).toBe(true);
    expect(t.args.x?.type).toBe("number");
    expect(t.args.text?.type).toBe("string");
    expect(t.args.keys?.type).toBe("array");
  });

  it("模型工具 schema 能拿到物理键鼠工具", () => {
    const names = toolSchemasForModel().map((s) => s.function.name);
    expect(names).toContain("desktop_pointer");
    expect(names).toContain("desktop_input");
  });

  it("click 缺坐标 → BAD_ARGS", async () => {
    const r = await executeTool({ name: "desktop_input", args: { action: "click" } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });

  it("hotkey 少于两个键 → BAD_ARGS", async () => {
    const r = await executeTool({ name: "desktop_input", args: { action: "hotkey", keys: ["ctrl"] } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });

  it("未知 action → BAD_ARGS", async () => {
    const r = await executeTool({ name: "desktop_input", args: { action: "explode" } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });
});

describe("V8.5 book-to-skill 抽取工具", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("book_extract 已注册、on-demand、低风险", () => {
    const t = getTool("book_extract")!;
    expect(t.available).toBe(true);
    expect(t.tier).toBe("on-demand");
    expect(riskOfTool("book_extract")).toBe("low");
  });

  it("schema 带 path / outDir，且 path 必填", () => {
    const t = getTool("book_extract")!;
    expect(t.args.path?.required).toBe(true);
    expect(t.args.outDir?.type).toBe("string");
  });

  it("缺 path → BAD_ARGS（不会触碰文件系统）", async () => {
    const r = await executeTool({ name: "book_extract", args: {} }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });
});

describe("V8.5 Windows 效率工具接入", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("4 个工具注册、可用、on-demand", () => {
    for (const name of ["external_tools_probe", "everything_search", "upscale_image", "tailscale_status"]) {
      const t = getTool(name)!;
      expect(t.available).toBe(true);
      expect(t.tier).toBe("on-demand");
    }
  });

  it("只读工具低风险，放大工具中风险", () => {
    expect(riskOfTool("everything_search")).toBe("low");
    expect(riskOfTool("tailscale_status")).toBe("low");
    expect(riskOfTool("upscale_image")).toBe("medium");
  });

  it("everything_search 必填 query", () => {
    const t = getTool("everything_search")!;
    expect(t.args.query?.required).toBe(true);
    expect(t.args.limit?.type).toBe("number");
  });

  it("upscale_image 必填 input，带 scale/model", () => {
    const t = getTool("upscale_image")!;
    expect(t.args.input?.required).toBe(true);
    expect(t.args.scale?.type).toBe("number");
    expect(t.args.model?.type).toBe("string");
  });

  it("缺 query / input → BAD_ARGS（不触碰外部进程）", async () => {
    expect((await executeTool({ name: "everything_search", args: {} }, {})).error?.code).toBe("BAD_ARGS");
    expect((await executeTool({ name: "upscale_image", args: {} }, {})).error?.code).toBe("BAD_ARGS");
  });
});

describe("V8.3 闭环协议（Observe-Act-Verify）", () => {
  it("闭环提示词含三步与 STALE_REF 重快照指令", async () => {
    const { DESKTOP_LOOP_PROMPT } = await import("../src/stores/toolLoop");
    expect(DESKTOP_LOOP_PROMPT).toContain("Observe");
    expect(DESKTOP_LOOP_PROMPT).toContain("Act");
    expect(DESKTOP_LOOP_PROMPT).toContain("Verify");
    expect(DESKTOP_LOOP_PROMPT).toContain("STALE_REF");
    expect(DESKTOP_LOOP_PROMPT).toContain("重新");
  });
});

// P1-6：UIA 失败三级兜底（重定位重试 → 坐标/键盘回退 → 明确报错）的模型可见面。
describe("P1-6 眼手三级兜底 · 模型可见面", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("desktop_act 描述告知 via 回执与兜底耗尽错误码", () => {
    const desc = getTool("desktop_act")!.description;
    expect(desc).toContain("via");
    expect(desc).toContain("UIA_FALLBACK_EXHAUSTED");
  });

  it("兜底耗尽时指路看图 + 坐标工具（不让模型原样重试）", () => {
    const desc = getTool("desktop_act")!.description;
    expect(desc).toContain("desktop_look");
    expect(desc).toContain("desktop_input");
  });

  it("闭环协议写明三级兜底由工具自动完成、失败后改走看图", async () => {
    const { DESKTOP_LOOP_PROMPT } = await import("../src/stores/toolLoop");
    expect(DESKTOP_LOOP_PROMPT).toContain("UIA_FALLBACK_EXHAUSTED");
    expect(DESKTOP_LOOP_PROMPT).toContain("desktop_look");
  });
});
