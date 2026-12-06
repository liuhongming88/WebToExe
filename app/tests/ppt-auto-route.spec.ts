// PPT 自动触发（V9.6）：把 ppt-master 的「场景判定 → 叙事 → 拆页 → 可编辑交付」方法论
// 融进 ppt_maker 之后，必须保证「说人话就能触发」，且不会被网页兜底/模型仲裁抢走。
import { describe, expect, it } from "vitest";
import { matchSkillRoute, SKILL_ROUTE_RULES } from "../src/utils/skillRoute";
import { analyzeIntent } from "../src/stores/requirement";

const INSTALLED = ["ppt_maker", "word_maker", "mobile_web", "cpp_console", "cpp_gui", "python"];

describe("PPT 触发词表", () => {
  it("路由表里登记了 ppt_maker，且是切换型（select）", () => {
    const rule = SKILL_ROUTE_RULES.find((r) => r.id === "ppt_maker");
    expect(rule).toBeTruthy();
    expect(rule?.mode).toBe("select");
    expect(rule?.budget).toBeGreaterThanOrEqual(9000);
  });

  it("「做个汇报PPT」命中 ppt_maker", () => {
    const r = matchSkillRoute("帮我做个汇报PPT，12 页左右，给业务负责人讲", INSTALLED);
    expect(r?.id).toBe("ppt_maker");
    expect(r?.mode).toBe("select");
  });

  it("路演 / 答辩 / 述职 / 培训课件 都认", () => {
    for (const text of ["写个路演稿", "准备答辩的材料", "做个述职报告", "做一份培训课件"]) {
      expect(matchSkillRoute(text, INSTALLED)?.id, text).toBe("ppt_maker");
    }
  });

  it("「写个 ppt 播放器」不触发（negative 抵消，不误伤代码任务）", () => {
    expect(matchSkillRoute("写个 ppt 播放器", INSTALLED)).toBeNull();
  });

  it("没装 ppt_maker 就不给入口（不给模型幻觉）", () => {
    expect(matchSkillRoute("做个 PPT", ["mobile_web"])).toBeNull();
  });
});

describe("意图分析：PPT 走文档通道，不进网页出码", () => {
  it("「帮我做一份客户方案PPT」→ developer + ppt_maker（L4）", () => {
    const intent = analyzeIntent("帮我做一份客户方案PPT，给制造业客户的信息化负责人讲", INSTALLED);
    expect(intent.skill).toBe("ppt_maker");
    expect(intent.mode).toBe("developer");
    expect(intent.layer).toBe("L4 领域语义");
  });

  it("「做个文本计算器」不会被 PPT 规则吃掉（回归保护）", () => {
    const intent = analyzeIntent("写一个文本计算器 命令行风格 单文件", INSTALLED);
    expect(intent.skill).not.toBe("ppt_maker");
  });
});
