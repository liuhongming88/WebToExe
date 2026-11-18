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
