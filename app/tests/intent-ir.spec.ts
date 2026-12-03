import { describe, expect, it } from "vitest";
import {
  buildUnifiedIntentIR,
  renderIRBlock,
  toIRAction,
  type UnifiedIntentIR,
} from "../src/utils/intentIR";

describe("意图唯一事实源 UnifiedIntentIR", () => {
  it("动作收敛到统一口径，未知动作不静默当 CREATE", () => {
    expect(toIRAction("create")).toBe("CREATE");
    expect(toIRAction("modify")).toBe("MODIFY");
    expect(toIRAction("build")).toBe("BUILD");
    expect(toIRAction("analyze")).toBe("ANALYZE");
    expect(toIRAction("chat")).toBe("CHAT");
    expect(toIRAction("")).toBe("CHAT");
    expect(toIRAction(undefined, "analyze")).toBe("ANALYZE");
  });

  it("否定对比：排除项被保留且永不被副脑结论覆盖", () => {
    const ir = buildUnifiedIntentIR({
      raw: "不是网页，要能双击运行的exe",
      action: "CREATE",
      language: "html",
      agent: { action: "create", language: "html", non_goals: [] },
    });
    expect(ir.excluded.some((x) => x.includes("网页"))).toBe(true);
    expect(ir.normalized).toContain("exe");
    expect(ir.excluded).not.toContain("");
  });

  it("合并副脑语义补全：goal / features / constraints 一处收敛", () => {
    const ir = buildUnifiedIntentIR({
      raw: "做个能计分的打地鼠",
      action: "CREATE",
      language: "html",
      domain: "game",
      agent: {
        action: "create",
        goal: "做一个能计分的打地鼠小游戏",
        features: ["计分", "倒计时", "重开"],
        constraints: ["离线", "单文件"],
        confidence: 88,
      },
    });
    expect(ir.action).toBe("CREATE");
    expect(ir.goal).toBe("做一个能计分的打地鼠小游戏");
    expect(ir.features).toEqual(["计分", "倒计时", "重开"]);
    expect(ir.constraints).toEqual(["离线", "单文件"]);
    expect(ir.confidence).toBe(88);
  });

  it("指代消解：结合最近原话还原「刚才那个改成深色」", () => {
    const ir = buildUnifiedIntentIR({
      raw: "刚才那个改成深色",
      action: "MODIFY",
      recent: ["做一个数据大屏"],
    });
    expect(ir.normalized.length).toBeGreaterThan(0);
    expect(ir.action).toBe("MODIFY");
  });

  it("无副脑无回显时给出确定性兜底，置信度不高估", () => {
    const ir = buildUnifiedIntentIR({ raw: "做个贪吃蛇", action: "CREATE" });
    expect(ir.goal).toContain("贪吃蛇");
    expect(ir.confidence).toBe(55);
    expect(ir.features).toEqual([]);
    expect(ir.source).toBe("local");
  });

  it("渲染块包含排除项，供执行与验收共同消费", () => {
    const ir: UnifiedIntentIR = buildUnifiedIntentIR({
      raw: "不是网页，要exe",
      action: "CREATE",
      language: "cpp",
      agent: { action: "create", goal: "桌面程序" },
    });
    const block = renderIRBlock(ir);
    expect(block).toContain("意图事实源 · 唯一口径");
    expect(block).toContain("动作：CREATE");
    expect(block).toContain("明确排除");
  });
});
