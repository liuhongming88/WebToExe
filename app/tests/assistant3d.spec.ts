import { describe, expect, it } from "vitest";
import { pickClipName } from "../src/components/assistant3d/clipMatch";

describe("3D 助手 · 动画名匹配", () => {
  const expo = ["Dance", "Death", "Idle", "Jump", "No", "Punch", "Running", "Sitting", "Standing", "ThumbsUp", "Walking", "WalkJump", "Wave", "Yes"];

  it("精确匹配优先，不被包含匹配抢先", () => {
    // 候选中 "Stand" 会包含匹配到 Standing，但精确候选 "Standing" 存在时应先命中
    expect(pickClipName(expo, ["Standing", "Stand"])).toBe("Standing");
  });

  it("忽略大小写精确匹配", () => {
    expect(pickClipName(expo, ["idle"])).toBe("Idle");
    expect(pickClipName(["idle", "run"], ["Idle"])).toBe("idle");
  });

  it("精确全不中时退回包含匹配", () => {
    expect(pickClipName(expo, ["thumb"])).toBe("ThumbsUp");
    expect(pickClipName(["headShake", "sad_pose"], ["shake"])).toBe("headShake");
  });

  it("按候选顺序取第一个可命中的，保证优先级语义", () => {
    expect(pickClipName(expo, ["Attack", "ThumbsUp", "Yes"])).toBe("ThumbsUp");
    expect(pickClipName(expo, ["Attack", "Missing", "Idle"])).toBe("Idle");
  });

  it("无任何命中时返回 null，调用方应保持当前姿态而不是重置", () => {
    expect(pickClipName(expo, ["Attack", "Fly"])).toBe(null);
  });

  it("包含匹配是兜底语义：Run 会落到 Running，Walk 会落到 Walking", () => {
    expect(pickClipName(expo, ["Attack", "Run"])).toBe("Running");
    expect(pickClipName(expo, ["walk"])).toBe("Walking");
  });

  it("空入参安全返回 null", () => {
    expect(pickClipName([], ["Idle"])).toBe(null);
    expect(pickClipName(expo, [])).toBe(null);
  });

  it("派生重载形态复用助手动画库时可命中忙碌动作", () => {
    expect(pickClipName(expo, ["Punch", "Running", "Walking", "Idle"])).toBe("Punch");
  });
});
