// 圆桌发言回放纯函数（utils/roundtableReplay.ts）：
// 编译失败链路与支付页首代链路共用同一套回放文案，锁行为面即可。
import { describe, expect, it } from "vitest";
import { ROLE_LABEL, roleLabel, speechReplayLines } from "../src/utils/roundtableReplay";
import type { RoundSpeechResult } from "../src/api/modules/brain";

function sp(patch: Partial<RoundSpeechResult> = {}): RoundSpeechResult {
  return {
    role: "architect",
    title: "架构师",
    viewpoint: "建议抽掉冗余的中间层",
    verdict: "通过",
    tokens: 120,
    ts: 1_700_000_000,
    ...patch,
  };
}

describe("roleLabel", () => {
  it("优先后端 title", () => {
    expect(roleLabel(sp({ title: "架构师" }))).toBe("架构师");
  });

  it("title 缺失时按 slug 兜底，不暴露裸英文 slug", () => {
    expect(roleLabel({ role: "healer", title: "" })).toBe("自愈修复师");
    expect(roleLabel({ role: "QA", title: "" })).toBe("质检");
  });

  it("未知 slug 原样返回", () => {
    expect(roleLabel({ role: "unknown-role", title: "" })).toBe("unknown-role");
  });

  it("映射表覆盖五个圆桌角色", () => {
    for (const slug of ["pm", "architect", "coder", "qa", "healer"]) {
      expect(ROLE_LABEL[slug]).toBeTruthy();
    }
  });
});

describe("speechReplayLines", () => {
  it("空输入返回空数组（会议未开成不该报错）", () => {
    expect(speechReplayLines(undefined)).toEqual([]);
    expect(speechReplayLines([])).toEqual([]);
  });

  it("成功发言为 ok 级，标题含角色与 token", () => {
    const [line] = speechReplayLines([sp()]);
    expect(line.level).toBe("ok");
    expect(line.text).toContain("架构师");
    expect(line.text).toContain("120 tokens");
    expect(line.detail).toBe("建议抽掉冗余的中间层");
  });

  it("失败发言降为 warn 且原因进标题行", () => {
    const [line] = speechReplayLines([sp({ note: "网关 502" })]);
    expect(line.level).toBe("warn");
    expect(line.text).toContain("网关 502");
  });

  it("第二轮发言标注轮次，第一轮不标", () => {
    const lines = speechReplayLines([sp({ round: 1 }), sp({ round: 2 })]);
    expect(lines[0].text).not.toContain("第 2 轮");
    expect(lines[1].text).toContain("第 2 轮");
  });

  it("老数据没有 round 字段时按第一轮处理", () => {
    const [line] = speechReplayLines([sp({ round: undefined })]);
    expect(line.text).not.toContain("轮");
  });

  it("按原顺序输出，不重排", () => {
    const lines = speechReplayLines([
      sp({ title: "PM 产品经理" }),
      sp({ title: "架构师" }),
      sp({ title: "质检" }),
    ]);
    expect(lines.map((l) => l.text.includes("PM 产品经理"))).toEqual([true, false, false]);
    expect(lines[2].text).toContain("质检");
  });
});
