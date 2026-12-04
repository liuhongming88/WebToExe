import { describe, expect, it } from "vitest";
import {
  applyConversationDiscipline,
  buildDisciplineBlock,
  buildHypothesisSentence,
  classifyConversationMode,
  decideInformationState,
  disciplineBlockFor,
  parseUserDirectives,
  setActiveDisciplineBlock,
} from "../src/utils/conversationDiscipline";

describe("parseUserDirectives · 用户控制语", () => {
  it("先听我说 / 别急着给建议 → listenOnly", () => {
    const d = parseUserDirectives("先听我说，别急着给建议");
    expect(d.listenOnly).toBe(true);
    expect(d.any).toBe(true);
    expect(d.cleanText).toBe("");
  });

  it("只问我一个问题 → oneQuestion，且从需求里剥离", () => {
    const d = parseUserDirectives("做个计算器，只问我一个问题");
    expect(d.oneQuestion).toBe(true);
    expect(d.cleanText).toBe("做个计算器");
  });

  it("先不要用公式 → noTemplate，且保留真实需求", () => {
    const d = parseUserDirectives("先不要用公式，帮我做个网页");
    expect(d.noTemplate).toBe(true);
    expect(d.cleanText).toBe("帮我做个网页");
  });

  it("这个假设不对 → retractHypothesis", () => {
    const d = parseUserDirectives("这个假设不对，我要的是 exe 不是网页");
    expect(d.retractHypothesis).toBe(true);
    expect(d.cleanText).toContain("我要的是 exe");
  });

  it("结束这里 / 不生成续谈摘要 → endHere + noSummary", () => {
    const d = parseUserDirectives("结束这里，不生成续谈摘要");
    expect(d.endHere).toBe(true);
    expect(d.noSummary).toBe(true);
    expect(d.cleanText).toBe("");
  });

  it("不误伤「结束对话按钮」这类真实需求", () => {
    const d = parseUserDirectives("帮我做一个结束对话按钮");
    expect(d.endHere).toBe(false);
    expect(d.cleanText).toBe("帮我做一个结束对话按钮");
  });

  it("换成研究模式 → switchTo=research", () => {
    const d = parseUserDirectives("换成研究模式，看看这个项目能不能接");
    expect(d.switchTo).toBe("research");
    expect(d.cleanText).toBe("看看这个项目能不能接");
  });

  it("没有控制语时 any=false，原文不动", () => {
    const d = parseUserDirectives("做个贪吃蛇小游戏");
    expect(d.any).toBe(false);
    expect(d.matched).toEqual([]);
    expect(d.cleanText).toBe("做个贪吃蛇小游戏");
  });
});

describe("classifyConversationMode · 对话姿态", () => {
  it("问候 → 倾听", () => {
    expect(classifyConversationMode("你好").mode).toBe("listen");
  });

  it("情绪表达 → 倾听，不推进执行（置信度够高，可安全跳过澄清）", () => {
    const m = classifyConversationMode("最近好焦虑，晚上睡不着");
    expect(m.mode).toBe("listen");
    expect(m.wantsDeliverable).toBe(false);
    expect(m.confidence).toBeGreaterThanOrEqual(70);
  });

  it("只打名词（贪吃蛇）不算明确闲聊，保留原澄清闸门", () => {
    const m = classifyConversationMode("贪吃蛇");
    expect(m.mode).toBe("listen");
    expect(m.confidence).toBeLessThan(70);
  });

  it("明确交付 → 执行", () => {
    const m = classifyConversationMode("做个贪吃蛇小游戏");
    expect(m.mode).toBe("action");
    expect(m.wantsDeliverable).toBe(true);
  });

  it("只有形态没有内容（帮我做个）→ 澄清", () => {
    expect(classifyConversationMode("帮我做个").mode).toBe("clarify");
  });

  it("分析请求 → 研究", () => {
    expect(classifyConversationMode("分析一下项目结构").mode).toBe("research");
  });

  it("文案请求 → 内容创作，不写码", () => {
    expect(classifyConversationMode("写一篇产品文案").mode).toBe("content");
  });

  it("问概念 → 方法解释", () => {
    expect(classifyConversationMode("C++ 是什么").mode).toBe("learn");
  });

  it("改现有界面 → 执行", () => {
    expect(classifyConversationMode("把按钮改成蓝色").mode).toBe("action");
  });
});

describe("decideInformationState · 信息三态", () => {
  it("倾听 → 直接回应，不追问", () => {
    expect(decideInformationState({ mode: "listen", missing: ["content"] }).state).toBe("answer");
  });

  it("信息够 → 直接推进", () => {
    expect(decideInformationState({ mode: "action", missing: [] }).state).toBe("answer");
  });

  it("缺 content → 只问最关键一问", () => {
    const d = decideInformationState({ mode: "action", missing: ["content"] });
    expect(d.state).toBe("clarify");
    expect(d.slot).toBe("content");
  });

  it("只有弱缺口（features）→ 不追问，带假设推进", () => {
    expect(decideInformationState({ mode: "action", missing: ["features"] }).state).toBe("answer");
  });

  it("缺 acceptance → 必问（影响验收）", () => {
    const d = decideInformationState({ mode: "action", missing: ["acceptance"] });
    expect(d.state).toBe("clarify");
    expect(d.slot).toBe("acceptance");
  });

  it("用户否定假设 → 先 hold，不推进", () => {
    const d = decideInformationState({
      mode: "action",
      missing: [],
      directives: parseUserDirectives("这个假设不对"),
    });
    expect(d.state).toBe("hold");
  });

  it("先听我说 → answer（只回应）", () => {
    const d = decideInformationState({
      mode: "action",
      missing: ["content"],
      directives: parseUserDirectives("先听我说"),
    });
    expect(d.state).toBe("answer");
  });
});

describe("buildHypothesisSentence · 假设只当假设", () => {
  it("两个候选 → 标准假设句式", () => {
    const s = buildHypothesisSentence(["孩子怕失败", "学习困难"]);
    expect(s).toContain("有一种可能是");
    expect(s).toContain("也可能与");
    expect(s).toContain("我还不能确定");
    expect(s).toContain("哪部分贴近");
  });

  it("空候选 → 空串，不硬编", () => {
    expect(buildHypothesisSentence([])).toBe("");
    expect(buildHypothesisSentence(["   "])).toBe("");
  });

  it("最多 3 个候选，去重", () => {
    const s = buildHypothesisSentence(["A", "A", "B", "C", "D"]);
    expect(s).toContain("A");
    expect(s).toContain("B");
    expect(s).toContain("C");
    expect(s).not.toContain("D");
  });
});

describe("buildDisciplineBlock · prompt 纪律块", () => {
  it("无控制语 → 空串（老行为不变）", () => {
    expect(buildDisciplineBlock(parseUserDirectives("做个计算器"))).toBe("");
  });

  it("先听我说 → 先倾听规则", () => {
    expect(buildDisciplineBlock(parseUserDirectives("先听我说"))).toContain("先倾听");
  });

  it("只问一个 → 单问题规则", () => {
    expect(buildDisciplineBlock(parseUserDirectives("只问我一个问题"))).toContain("只问一个问题");
  });

  it("撤回假设 → 撤回规则", () => {
    expect(buildDisciplineBlock(parseUserDirectives("这个假设不对"))).toContain("撤回");
  });
});

describe("applyConversationDiscipline · 一站式入口", () => {
  it("剥离控制语后返回可路由文本与纪律块", () => {
    const r = applyConversationDiscipline("做个计算器，只问我一个问题", { missing: [] });
    expect(r.text).toBe("做个计算器");
    expect(r.hasContent).toBe(true);
    expect(r.mode.mode).toBe("action");
    expect(r.block).toContain("只问一个问题");
  });

  it("只有控制语时回退原话，不制造空需求", () => {
    const r = applyConversationDiscipline("先听我说");
    expect(r.text).toBe("先听我说");
    expect(r.hasContent).toBe(false);
    expect(r.mode.mode).toBe("listen");
    expect(r.info.state).toBe("answer");
  });

  it("缺内容时给出澄清槽位", () => {
    const r = applyConversationDiscipline("帮我做个", { missing: ["content"] });
    expect(r.mode.mode).toBe("clarify");
    expect(r.info.state).toBe("clarify");
    expect(r.info.slot).toBe("content");
  });
});

describe("会话级纪律块 · prompt 组装读取", () => {
  it("按清洗后的需求取回纪律块", () => {
    setActiveDisciplineBlock("做个计算器", "【对话纪律】只问一个");
    expect(disciplineBlockFor("做个计算器")).toContain("只问一个");
  });

  it("换需求自动失效，不把上一轮纪律带进新任务", () => {
    setActiveDisciplineBlock("做个计算器", "【对话纪律】只问一个");
    expect(disciplineBlockFor("做个记事本")).toBe("");
  });

  it("原文与归一化文本能对上（全角空格 / 弯引号）", () => {
    setActiveDisciplineBlock("做个　“计算器”", "【对话纪律】别套模板");
    expect(disciplineBlockFor('做个 "计算器"')).toContain("别套模板");
  });

  it("空块不覆盖同一需求已识别的纪律", () => {
    setActiveDisciplineBlock("做个计算器", "【对话纪律】先倾听");
    setActiveDisciplineBlock("做个计算器", "");
    expect(disciplineBlockFor("做个计算器")).toContain("先倾听");
  });

  it("新需求可以显式清空旧纪律", () => {
    setActiveDisciplineBlock("做个计算器", "【对话纪律】先倾听");
    setActiveDisciplineBlock("做个记事本", "");
    expect(disciplineBlockFor("做个记事本")).toBe("");
    expect(disciplineBlockFor("做个计算器")).toBe("");
  });
});
