import { describe, expect, it } from "vitest";
import {
  fallbackPlan,
  parsePlannerReply,
  planToSummary,
} from "../src/utils/plannerParse";

describe("任务计划解析", () => {
  it("解析 ```json 围栏里的对象计划", () => {
    const reply = [
      "好的，计划如下：",
      "```json",
      JSON.stringify({
        steps: [
          { title: "生成完整源码", verify: "代码块闭合" },
          { title: "编译通过", verify: "g++ 退出码 0" },
        ],
      }),
      "```",
    ].join("\n");
    const plan = parsePlannerReply(reply);
    expect(plan?.source).toBe("model");
    expect(plan?.steps.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(plan?.steps[1].verify).toBe("g++ 退出码 0");
  });

  it("兼容纯数组与字符串步骤", () => {
    const plan = parsePlannerReply('{"steps":["写代码","编译","运行"]}');
    expect(plan?.steps).toHaveLength(3);
    expect(plan?.steps[0].title).toBe("写代码");
  });

  it("解析失败返回 null，由固定流水线兜底", () => {
    expect(parsePlannerReply("我建议先分析一下需求")).toBeNull();
    expect(parsePlannerReply('{"steps":[]}')).toBeNull();
  });

  it("步骤上限 8 条，过滤空标题", () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({ title: `步骤${i}` }));
    steps.splice(2, 0, { title: "   " });
    const plan = parsePlannerReply(JSON.stringify({ steps }));
    expect(plan?.steps).toHaveLength(8);
    expect(plan?.steps.every((s) => s.title.trim().length > 0)).toBe(true);
  });

  it("固定流水线按语言给出可验收步骤", () => {
    const cpp = fallbackPlan("cpp");
    const html = fallbackPlan("html");
    expect(cpp.steps).toHaveLength(4);
    expect(cpp.steps[1].verify).toContain("退出码");
    expect(html.steps[3].title).toContain("HTML");
    expect(planToSummary(cpp)).toContain("s1·");
  });
});
