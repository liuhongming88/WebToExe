// V8.3 融入②：两层调用 + user 层不可互调不变量
import { describe, expect, it } from "vitest";
import {
  layerOf,
  assertInvocation,
  firstIllegalCall,
  ORCHESTRATOR_ACTIONS,
} from "../src/utils/skillInvocationGuard";

describe("skillInvocationGuard · 分层判定", () => {
  it("编排层动作归 user，原子工具归 model", () => {
    expect(layerOf("assemble_combo_skill")).toBe("user");
    expect(layerOf("invoke_plugin")).toBe("user");
    expect(layerOf("dispatch")).toBe("user");
    expect(layerOf("read_file")).toBe("model");
    expect(layerOf("write_file")).toBe("model");
    expect(layerOf("tdd")).toBe("model");
    expect(ORCHESTRATOR_ACTIONS.has("run_employee")).toBe(true);
  });
});

describe("assertInvocation · 核心不变量", () => {
  it("user 层可调 model 纪律层工具（放行）", () => {
    const v = assertInvocation("write_file", {
      from: "user",
      fromName: "assemble_combo_skill",
    });
    expect(v.allowed).toBe(true);
  });

  it("user 层不可调另一个 user 编排层（拒绝）", () => {
    const v = assertInvocation("invoke_plugin", {
      from: "user",
      fromName: "assemble_combo_skill",
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toMatch(/编排层不可互调/);
  });

  it("model 层可调任何层（插件入口放行）", () => {
    expect(assertInvocation("invoke_plugin", { from: "model" }).allowed).toBe(true);
    expect(assertInvocation("read_file", { from: "model" }).allowed).toBe(true);
  });

  it("调用栈环路检测：目标已在栈中一律拒绝（含跨层 user→model→user）", () => {
    const v = assertInvocation("assemble_combo_skill", {
      from: "model",
      fromName: "invoke_plugin",
      stack: ["assemble_combo_skill", "write_file"],
    });
    expect(v.allowed).toBe(false);
    expect(v.reason).toMatch(/循环调用/);
  });
});

describe("firstIllegalCall · 调用链推演", () => {
  it("合法链：编排 → 纪律 → 完成，无拒绝", () => {
    expect(firstIllegalCall(["assemble_combo_skill", "write_file", "compile"], "model")).toBe(-1);
  });

  it("非法链：编排 → 编排，返回被拒下标", () => {
    expect(firstIllegalCall(["assemble_combo_skill", "invoke_plugin"], "model")).toBe(1);
  });

  it("从 user 起点直接调 user 动作，index 0 即拒绝", () => {
    expect(firstIllegalCall(["invoke_plugin", "read_file"], "user")).toBe(0);
  });
});
