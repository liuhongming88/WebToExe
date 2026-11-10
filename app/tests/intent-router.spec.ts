// 三层叠加认知架构 · 意图路由单测
// 第一层 上下文锚定 / 第二层 历史记忆唤醒 / 第三层 副脑推理 / 本地正则兜底
import { describe, expect, it, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  decideIntent,
  skillLanguageOf,
  uiTypeFromSkill,
  uiTypeFromLang,
  memoryDominantLanguage,
  shouldClarifyIntent,
  type IntentCtx,
} from "../src/stores/requirement";
import { useMemoryStore } from "../src/stores/memory";

const noCtx = (over: Partial<IntentCtx> = {}): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  ...over,
});

const brain = (language: string, uiType = "", source = "brain", confidence = 75) => ({
  ok: true,
  source: source as "brain" | "local",
  intent_type: "code" as const,
  language: language as "cpp" | "html" | "python" | "",
  ui_type: uiType as "console" | "gui" | "web" | "mobile" | "dashboard" | "",
  confidence,
});

describe("技能名映射：技能 → 语言 / 交付形态", () => {
  it("C++ 类技能映射 cpp，H5 类映射 html，Python 映射 python", () => {
    expect(skillLanguageOf("cpp_console")).toBe("cpp");
    expect(skillLanguageOf("cpp_gui")).toBe("cpp");
    expect(skillLanguageOf("cpp_qt")).toBe("cpp");
    expect(skillLanguageOf("mobile_web")).toBe("html");
    expect(skillLanguageOf("bigdata_dashboard")).toBe("html");
    expect(skillLanguageOf("kid_game_ui")).toBe("html");
    expect(skillLanguageOf("python")).toBe("python");
    expect(skillLanguageOf("")).toBeNull();
  });

  it("技能 → ui_type 细分", () => {
    expect(uiTypeFromSkill("cpp_console")).toBe("console");
    expect(uiTypeFromSkill("cpp_gui")).toBe("gui");
    expect(uiTypeFromSkill("cpp_qt")).toBe("gui");
    expect(uiTypeFromSkill("mobile_web")).toBe("mobile");
    expect(uiTypeFromSkill("bigdata_dashboard")).toBe("dashboard");
    expect(uiTypeFromSkill("python")).toBe("");
  });

  it("按语言 + 文本推导 ui_type", () => {
    expect(uiTypeFromLang("cpp", "写个控制台程序")).toBe("console");
    expect(uiTypeFromLang("cpp", "做一个带窗口的记事本")).toBe("gui");
    expect(uiTypeFromLang("html", "做一个手机端页面")).toBe("mobile");
    expect(uiTypeFromLang("html", "做一个数据大屏")).toBe("dashboard");
    // 既有语义：BOARD_INTENT_RE 把「网页」也归为 dashboard（与 resolveWebTarget 一致）
    expect(uiTypeFromLang("html", "做个好看的网页")).toBe("dashboard");
    // 无大屏/移动端词 → 通用 web
    expect(uiTypeFromLang("html", "做个好看的动画")).toBe("web");
    expect(uiTypeFromLang("python", "批量改名")).toBe("");
  });
});

describe("第一层：上下文锚定（Context）", () => {
  it("技能锁定 C++ 且文本无相反特征 → 强制锁定 cpp（绝不无脑切换）", () => {
    const d = decideIntent("写个 Hello World", noCtx({ contextLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("context");
  });

  it("手动 H5 技能锁定 html 时，文本无点名 → 保持 html", () => {
    const d = decideIntent("做个好看的页面", noCtx({ contextLang: "html" }));
    expect(d.language).toBe("html");
    expect(d.source).toBe("context");
  });

  it("上下文锁定 C++ 但文本明确「写个网页」→ 冲突，放行副脑/本地判断", () => {
    // detectExplicitLanguage("写个网页大屏") = html ≠ cpp → 冲突，不再锚定
    const d = decideIntent("写个网页大屏", noCtx({ contextLang: "cpp" }));
    expect(d.source).not.toBe("context");
  });

  it("上下文锁定 html 但文本点名「用 C++ 写控制台」→ 冲突，允许切换", () => {
    const d = decideIntent("用 C++ 写个控制台", noCtx({ contextLang: "html" }));
    expect(d.language).toBe("cpp"); // 显式 cpp 硬锁
    expect(d.source).not.toBe("context");
  });
});

describe("第三层：副脑推理（Brain · 核心）", () => {
  it("副脑返回 cpp → 采用（source=brain）", () => {
    const d = decideIntent("帮我写个程序", noCtx({ brain: brain("cpp", "console") }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("brain");
    expect(d.ui_type).toBe("console");
  });

  it("副脑不可用（null）且无上下文 → 本地正则兜底", () => {
    const d = decideIntent("做一个打地鼠 H5", noCtx());
    expect(d.language).toBe("html");
    expect(d.source).toBe("local");
  });

  it("上下文锚定覆盖副脑：技能锁 cpp，副脑说 html，文本无点名 → 保持 cpp", () => {
    const d = decideIntent("写个程序", noCtx({ contextLang: "cpp", brain: brain("html", "web") }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("context");
  });

  it("副脑本地兜底（source=local）但返回语言 → 标注 brain-local", () => {
    const d = decideIntent("做个计算器", noCtx({ brain: brain("cpp", "console", "local") }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("brain-local");
  });
});

describe("第二层：历史记忆唤醒（Memory）", () => {
  it("文本模棱两可（无点名）+ 历史 C++ 主导 → 推断 cpp", () => {
    const d = decideIntent("帮我写个程序", noCtx({ memoryLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("memory");
  });

  it("文本明确点名其他语言时，记忆先验不覆盖", () => {
    const d = decideIntent("做一个打地鼠 H5 小游戏", noCtx({ memoryLang: "cpp" }));
    expect(d.language).toBe("html"); // 显式 html 硬锁优先
    expect(d.source).not.toBe("memory");
  });
});

describe("第二层：memoryDominantLanguage 读历史偏好", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("历史 C++ 技能占绝对多数 → 返回 cpp", () => {
    const mem = useMemoryStore();
    mem.prefs = [
      { key: "ui.skill", value: "C++ 纯控制台程序" },
      { key: "ui.skill", value: "C++ Win32 原生 GUI" },
      { key: "ui.skill", value: "H5 移动端网页" },
    ];
    expect(memoryDominantLanguage()).toBe("cpp");
  });

  it("样本不足（<2 条）不硬套先验", () => {
    const mem = useMemoryStore();
    mem.prefs = [{ key: "ui.skill", value: "C++ 纯控制台程序" }];
    expect(memoryDominantLanguage()).toBeNull();
  });

  it("无语言相关偏好 → 返回 null", () => {
    const mem = useMemoryStore();
    mem.prefs = [{ key: "ui.theme", value: "dark" }];
    expect(memoryDominantLanguage()).toBeNull();
  });
});

describe("终极意图理解引擎 · 置信度评分（confidence 0-100）", () => {
  it("显式点名语言 → 置信度 90（零歧义，绝不触发澄清）", () => {
    const d = decideIntent("用 C++ 写个控制台 Hello World", noCtx());
    expect(d.language).toBe("cpp");
    expect(d.confidence).toBe(90);
    expect(d.confidence >= 70).toBe(true);
  });

  it("上下文锚定（技能锁定/预览代码）→ 置信度 85（强信号，不打断）", () => {
    const d = decideIntent("写个 Hello World", noCtx({ contextLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("context");
    expect(d.confidence).toBe(85);
  });

  it("副脑返回语言 → 透传副脑置信度", () => {
    const d = decideIntent("做个东西", noCtx({ brain: brain("html", "web", "brain", 88) }));
    expect(d.language).toBe("html");
    expect(d.source).toBe("brain");
    expect(d.confidence).toBe(88);
  });

  it("副脑没给置信度（老字段）→ 保守按 60，仍可能触发澄清", () => {
    const d = decideIntent("做个东西", noCtx({ brain: brain("cpp", "console", "brain") }));
    // brain() 默认 confidence=75，手动构造无 confidence 的旧结构
    const legacy = { ok: true, source: "brain", intent_type: "code", language: "cpp", ui_type: "console" } as const;
    const d2 = decideIntent("做个东西", noCtx({ brain: legacy as never }));
    expect(d.confidence).toBe(75);
    expect(d2.confidence).toBe(60);
  });

  it("副脑返回低置信度（40）→ 透传，触发澄清（<70）", () => {
    const d = decideIntent("做个东西", noCtx({ brain: brain("cpp", "console", "brain", 40) }));
    expect(d.confidence).toBe(40);
    expect(d.confidence < 70).toBe(true);
  });

  it("副脑明确弃权（language 空）→ 落到记忆唤醒 75 或本地兜底 55", () => {
    const d = decideIntent("帮我写个代码", noCtx({ brain: brain("", "", "brain", 30) }));
    // 副脑语言为空 → 分支③ 不成立 → 无记忆 → 本地兜底（故意 <70 触发澄清）
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("local");
    expect(d.confidence).toBe(55);
  });

  it("记忆唤醒（历史主导 C++）→ 置信度 75（合理线索，不打断）", () => {
    const d = decideIntent("帮我写个代码", noCtx({ memoryLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("memory");
    expect(d.confidence).toBe(75);
  });

  it("无任何信号 → 本地兜底默认猜 C++，置信度 55（故意 <70 逼出澄清）", () => {
    const d = decideIntent("帮我写个代码", noCtx());
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("local");
    expect(d.confidence).toBe(55);
    expect(d.confidence < 70).toBe(true);
  });

  it("越界置信度被钳制到 0-100（防御副脑返回 120 / -5）", () => {
    const high = decideIntent("做个东西", noCtx({ brain: brain("cpp", "console", "brain", 120) }));
    expect(high.confidence).toBe(100);
    const low = decideIntent("做个东西", noCtx({ brain: brain("cpp", "console", "brain", -5) }));
    expect(low.confidence).toBe(0);
  });
});

describe("终极意图理解引擎 · 澄清闸门 shouldClarifyIntent", () => {
  const code = (confidence: number, language: string = "cpp") => ({
    intent_type: "code" as const,
    language: language as "cpp" | "html" | "python" | "",
    confidence,
  });

  it("置信度 <70 的代码意图 → 触发澄清（AI 主动问）", () => {
    expect(shouldClarifyIntent(code(55))).toBe(true);
    expect(shouldClarifyIntent(code(69))).toBe(true);
  });

  it("置信度 ≥70 的代码意图 → 不触发（AI 直接开干）", () => {
    expect(shouldClarifyIntent(code(70))).toBe(false);
    expect(shouldClarifyIntent(code(90))).toBe(false);
  });

  it("技术栈判定不了（language 空）→ 无论置信度都触发", () => {
    expect(shouldClarifyIntent(code(90, ""))).toBe(true);
  });

  it("非代码意图（chat / analyze）→ 不触发", () => {
    expect(
      shouldClarifyIntent({ intent_type: "chat", language: "cpp", confidence: 55 }),
    ).toBe(false);
    expect(
      shouldClarifyIntent({ intent_type: "analyze", language: "", confidence: 40 }),
    ).toBe(false);
  });

  it("空意图（副脑不可用且未判定）→ 不触发，走原流程", () => {
    expect(shouldClarifyIntent(null)).toBe(false);
  });

  it("澄清闭环：AI 猜不准 → 用户选择 → 回写显式点名 → 置信度 90 不再问", () => {
    // ① 初始：无任何信号，AI 默认猜 C++，置信度 55 → 触发澄清
    const ambiguous = decideIntent("帮我写个代码", noCtx());
    expect(ambiguous.confidence).toBe(55);
    expect(shouldClarifyIntent(ambiguous)).toBe(true);
    // ② 用户点「控制台 C++」→ ClarifyModal 组装回写串
    const choice = "用 C++ 写个控制台程序，需求：帮我写个代码";
    // ③ 回写后重跑意图路由：显式点名 → 置信度 90，不再触发澄清
    const locked = decideIntent(choice, noCtx());
    expect(locked.language).toBe("cpp");
    expect(locked.confidence).toBe(90);
    expect(shouldClarifyIntent(locked)).toBe(false);
    // ④ 闭环成立：AI 自动猜 → 猜不准主动问 → 用户定 → 不再猜
  });
});
