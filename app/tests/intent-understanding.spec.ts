import { describe, expect, it } from "vitest";
import {
  buildIncrementalEditBlock,
  buildIntentAgentPrompt,
  buildIntentEcho,
  contentSlotFilled,
  emptyIntentSlots,
  extractFeatures,
  mergeIntentSlots,
  missingSlots,
  needsContext,
  normalizeIntentText,
  parseIntentAgentReply,
  resolveAnaphora,
  resolveContrast,
  slotsToContext,
} from "../src/utils/intentUnderstanding";

describe("intentUnderstanding / 归一化与否定对比", () => {
  it("归一化全角空格、零宽字符与弯引号", () => {
    expect(normalizeIntentText("  做个\u3000“打地鼠”\u200b  ")).toBe('做个 "打地鼠"');
  });

  it("不是 A，要 B → 以 B 为准", () => {
    const r = resolveContrast("不是网页，要能双击运行的exe");
    expect(r.text).toBe("能双击运行的exe");
    expect(r.excluded).toEqual(["网页"]);
  });

  it("不要 A，改用 B → 以 B 为准", () => {
    const r = resolveContrast("不要C++，改用Python");
    expect(r.text).toBe("Python");
    expect(r.excluded).toEqual(["C++"]);
  });

  it("我说的是 B 不是 A → 以 B 为准", () => {
    const r = resolveContrast("我说的是网页不是exe");
    expect(r.text).toBe("网页");
    expect(r.excluded).toEqual(["exe"]);
  });
});

describe("intentUnderstanding / 指代与槽位", () => {
  it("刚才那个 + 裸修改指令需要上下文", () => {
    expect(needsContext("刚才那个改成深色")).toBe(true);
    expect(needsContext("改成深色")).toBe(true);
    expect(needsContext("用 C++ 写个计算器")).toBe(false);
  });

  it("指代消解把上一轮需求拼进来", () => {
    const text = resolveAnaphora("刚才那个改成深色", ["用 HTML 写个贪吃蛇"]);
    expect(text).toContain("贪吃蛇");
    expect(text).toContain("改成深色");
  });

  it("没有上下文时不强行拼接", () => {
    expect(resolveAnaphora("刚才那个改成深色", [])).toBe("刚才那个改成深色");
  });

  it("内容槽位：说出东西才算填上", () => {
    expect(contentSlotFilled("做个能计分的打地鼠")).toBe(true);
    expect(contentSlotFilled("做个网页")).toBe(false);
  });

  it("只给泛交付形态时优先缺内容", () => {
    const slots = missingSlots({ text: "做个网页", language: "", uiType: "" });
    expect(slots[0]).toBe("content");
  });

  it("明确语言与内容时不缺槽位", () => {
    const slots = missingSlots({ text: "用C++写个打地鼠游戏", language: "cpp", uiType: "console" });
    expect(slots).toEqual([]);
  });

  it("功能点抽取覆盖显式列表与常见功能词", () => {
    const f = extractFeatures("功能：计分、倒计时、重开");
    expect(f).toContain("计分");
    expect(f).toContain("倒计时");
  });

  it("程度/外观微调也算需要上下文（再大一点 / 换个颜色）", () => {
    expect(needsContext("再大一点")).toBe(true);
    expect(needsContext("小一点")).toBe(true);
    expect(needsContext("换个颜色")).toBe(true);
    expect(needsContext("用 C++ 写个计算器")).toBe(false);
  });
});

describe("intentUnderstanding / 多轮槽位表", () => {
  it("跟进轮沿用已确认槽位，只覆盖明确改变的部分", () => {
    const s1 = mergeIntentSlots(null, {
      text: "用 C++ 写个控制台贪吃蛇",
      language: "cpp",
      uiType: "console",
      features: ["计分"],
      constraints: ["离线"],
      project: "E:/p",
    });
    const s2 = mergeIntentSlots(s1, { text: "再大一点", project: "E:/p" });
    expect(s2.language).toBe("cpp");
    expect(s2.uiType).toBe("console");
    expect(s2.features).toEqual(["计分"]);
    expect(s2.constraints).toEqual(["离线"]);
    expect(s2.goal).toContain("接着");
  });

  it("显式改语言 → 覆盖语言，其余槽位保留", () => {
    const s1 = mergeIntentSlots(null, {
      text: "用 C++ 写个控制台贪吃蛇",
      language: "cpp",
      uiType: "console",
      project: "E:/p",
    });
    const s2 = mergeIntentSlots(s1, { text: "换成 Python 版本", language: "python", project: "E:/p" });
    expect(s2.language).toBe("python");
    expect(s2.uiType).toBe("console");
  });

  it("新需求 / 切项目 → 槽位重置，不把旧任务当对象", () => {
    const s1 = mergeIntentSlots(null, {
      text: "用 C++ 写个控制台贪吃蛇",
      language: "cpp",
      uiType: "console",
      features: ["计分"],
      project: "E:/p",
    });
    const s2 = mergeIntentSlots(s1, {
      text: "做一个打地鼠网页小游戏",
      language: "html",
      uiType: "web",
      action: "create",
      project: "E:/p",
    });
    expect(s2.language).toBe("html");
    expect(s2.features).toEqual([]);
    const s3 = mergeIntentSlots(s2, { text: "再大一点", project: "E:/q" });
    expect(s3.goal).toBe("再大一点");
    expect(s3.language).toBe("");
  });

  it("slotsToContext 无内容不占 token，有内容给出可读片段", () => {
    expect(slotsToContext(null)).toBe("");
    expect(slotsToContext(emptyIntentSlots("E:/p"))).toBe("");
    const ctx = slotsToContext({
      ...emptyIntentSlots("E:/p"),
      language: "cpp",
      uiType: "console",
      features: ["计分"],
    });
    expect(ctx).toContain("语言=cpp");
    expect(ctx).toContain("形态=console");
    expect(ctx).toContain("功能=计分");
  });

  it("有槽位才产出增量修改指令，且强制 apply_patch 禁止整份重写", () => {
    expect(buildIncrementalEditBlock(null)).toBe("");
    expect(buildIncrementalEditBlock(emptyIntentSlots("E:/p"))).toBe("");
    const block = buildIncrementalEditBlock({
      ...emptyIntentSlots("E:/p"),
      language: "cpp",
      uiType: "gui",
      features: ["计分", "暂停"],
    });
    expect(block).toContain("增量修改");
    expect(block).toContain("apply_patch");
    expect(block).toContain("禁止用 write_file 重写整份文件");
    expect(block).toContain("既有功能=计分、暂停");
    expect(block).toContain("ask_user");
  });
});

describe("intentUnderstanding / 理解回显", () => {
  it("回显包含目标与交付形态", () => {
    const echo = buildIntentEcho({
      text: "用C++写个打地鼠游戏",
      language: "cpp",
      uiType: "console",
      action: "create",
    });
    expect(echo.summary).toContain("打地鼠");
    expect(echo.summary).toContain("C++ 控制台程序");
    expect(echo.missing).toEqual([]);
  });

  it("内容缺失时回显仍保留原话，并标出缺口", () => {
    const echo = buildIntentEcho({ text: "做个网页", language: "html", uiType: "web", action: "create" });
    expect(echo.summary).toContain("做个网页");
    expect(echo.missing).toContain("content");
  });
});

describe("intentUnderstanding / 平台意图 Agent", () => {
  it("提示词要求单行 JSON 且包含关键字段", () => {
    const p = buildIntentAgentPrompt("做个能计分的打地鼠", "上一轮：用 HTML");
    expect(p).toContain("只输出一行 JSON");
    expect(p).toContain("missing_slots");
    expect(p).toContain("上文");
  });

  it("容忍代码围栏与前后解释", () => {
    const ir = parseIntentAgentReply('好的\n```json\n{"action":"create","goal":"打地鼠","language":"html","ui_type":"web","domain":"game","features":["计分"],"confidence":88}\n```');
    expect(ir?.action).toBe("create");
    expect(ir?.language).toBe("html");
    expect(ir?.features).toEqual(["计分"]);
  });

  it("非法语言返回 null，不瞎猜", () => {
    expect(parseIntentAgentReply('{"language":"java"}')).toBeNull();
  });

  it("缺省语言视为未判定，但结构仍可用", () => {
    const ir = parseIntentAgentReply('{"goal":"做个网页","ui_type":"web","confidence":70}');
    expect(ir?.language).toBe("");
    expect(ir?.ui_type).toBe("web");
  });
});
