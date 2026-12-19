// @vitest-environment jsdom
// 圆桌会议工具化（P1-2）：让主脑能主动召集多角色讨论，而不是只能等编译失败触发。
// 契约只锁行为面：工具是否存在、参数是否必填、风险级别、描述是否说清「只讨论不落地」。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { getTool, riskOfTool } from "../src/stores/toolRegistry";

describe("convene_roundtable 工具契约", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("已注册，且议题必填", () => {
    const t = getTool("convene_roundtable");
    expect(t).toBeTruthy();
    expect(t?.args.question?.required).toBe(true);
  });

  it("按需披露：五个角色的会议 token 重，不该常驻提示词", () => {
    expect(getTool("convene_roundtable")?.tier).toBe("on-demand");
  });

  it("低风险：只讨论不写盘不执行命令", () => {
    expect(riskOfTool("convene_roundtable")).toBe("low");
  });

  it("描述说明只讨论、不改文件，避免模型误以为它会自动落地", () => {
    const desc = getTool("convene_roundtable")?.description ?? "";
    expect(desc).toContain("不改任何文件");
    expect(desc).toContain("两轮");
  });
});
