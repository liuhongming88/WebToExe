// 三层叠加认知架构 · 意图路由单测
// 第一层 上下文锚定 / 第二层 历史记忆唤醒 / 第三层 副脑推理 / 本地正则兜底
import { describe, expect, it, beforeEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { api } from "../src/api/invoke";
import {
  clearIntentCache,
  decideIntent,
  skillLanguageOf,
  uiTypeFromSkill,
  uiTypeFromLang,
  memoryDominantLanguage,
  shouldClarifyIntent,
  domainFromText,
  useRequirementStore,
  POOL_DEGRADED_TEXT,
  POOL_CONGESTED_TEXT,
  parseWebAiIntent,
  type IntentCtx,
} from "../src/stores/requirement";
import { useMemoryStore } from "../src/stores/memory";
import { useToastStore } from "../src/stores/toast";
import { useWebchatStore } from "../src/stores/webchat";

const noCtx = (over: Partial<IntentCtx> = {}): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  ...over,
});

const brain = (language: string, uiType = "", source = "brain", confidence = 75, domain = "") => ({
  ok: true,
  source: source as "brain" | "local",
  intent_type: "code" as const,
  language: language as "cpp" | "html" | "python" | "",
  ui_type: uiType as "console" | "gui" | "web" | "mobile" | "dashboard" | "",
  domain: domain as "game" | "tool" | "data" | "network" | "vision" | "audio" | "",
  confidence,
});

// P0-7 语义缓存是模块级短 TTL 缓存：每条用例前清空，避免上一用例的真实模型结果串到下一用例
beforeEach(() => {
  clearIntentCache();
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
    // 2026-11-24 口径修正：交付形态与技能路由分表——普通「网页」= web，不再当大屏；
    // 路由层（BOARD_ROUTE_RE）仍保留「网页 → 桌面 Web 套壳」的弱信号命中（见 requirement.spec.ts:158）。
    expect(uiTypeFromLang("html", "做个好看的网页")).toBe("web");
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

describe("③.5 免 Key 免费池兜底（方案① · 置信度融合）", () => {
  const freePool = (
    language: string,
    uiType = "",
    source = "free-pool" as "free-pool" | "brain" | "local",
    confidence = 78,
    domain = "",
  ) => ({
    ok: true,
    source,
    intent_type: "code" as const,
    language: language as "cpp" | "html" | "python" | "",
    ui_type: uiType as "console" | "gui" | "web" | "mobile" | "dashboard" | "",
    domain: domain as "game" | "tool" | "data" | "network" | "vision" | "audio" | "",
    confidence,
  });

  it("规则没命中 + 免费池命中 html → 采用，source=free-pool，置信度 78（≥70 不弹窗）", () => {
    const d = decideIntent("帮我写个代码", noCtx({ freePool: freePool("html", "dashboard", "free-pool", 78, "data") }));
    expect(d.language).toBe("html");
    expect(d.source).toBe("free-pool");
    expect(d.confidence).toBe(78);
    expect(shouldClarifyIntent(d)).toBe(false); // 78 ≥70 → 不触发 Grill-Me
  });

  it("免费池兜底拉高置信度：规则 55 → 免费池 78，体验更顺滑不被打断", () => {
    const bare = decideIntent("帮我写个代码", noCtx());
    expect(bare.confidence).toBe(55); // 无兜底：55 → 弹窗
    expect(shouldClarifyIntent(bare)).toBe(true);
    const withPool = decideIntent("帮我写个代码", noCtx({ freePool: freePool("cpp", "console") }));
    expect(withPool.confidence).toBe(78); // 有兜底：78 → 不弹窗
    expect(shouldClarifyIntent(withPool)).toBe(false);
  });

  it("免费池命中 cpp → ui_type 按文本推导（console）", () => {
    const d = decideIntent("写个控制台程序", noCtx({ freePool: freePool("cpp") }));
    expect(d.language).toBe("cpp");
    expect(d.ui_type).toBe("console");
  });

  it("副脑命中时免费池不覆盖（副脑优先，freePool 仅在 brain 未命中时生效）", () => {
    const d = decideIntent("做个东西", noCtx({
      brain: brain("cpp", "console", "brain", 88),
      freePool: freePool("html", "dashboard"),
    }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("brain");
  });

  it("本地副脑结果不抢占真实免费池", () => {
    const d = decideIntent("帮我写个代码", noCtx({
      brain: brain("cpp", "console", "local"),
      freePool: freePool("html", "web", "free-pool"),
    }));
    expect(d.language).toBe("html");
    expect(d.source).toBe("free-pool");
  });

  it("免费池本地降级结果不得冒充真实 free-pool 命中", () => {
    const d = decideIntent("帮我写个代码", noCtx({
      freePool: freePool("html", "web", "local"),
    }));
    expect(d.source).toBe("local");
    expect(d.confidence).toBe(55);
    expect(shouldClarifyIntent(d)).toBe(true);
  });

  it("免费池未命中（language 空）→ 落本地兜底，不误用 freePool", () => {
    const d = decideIntent("帮我写个代码", noCtx({ freePool: freePool("") }));
    expect(d.source).toBe("local");
    expect(d.confidence).toBe(55);
  });

  it("免费池兜底 domain 融合：文本/副脑均未判域时用免费池域", () => {
    const d = decideIntent("做个东西", noCtx({ freePool: freePool("html", "dashboard", "free-pool", 78, "data") }));
    expect(d.domain).toBe("data");
  });

  it("resolveIntent：副脑本地降级带语言仍调用免费池并采用真实结果", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("cpp", "console", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("html", "web", "free-pool"));
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const d = await req.resolveIntent("帮我写个代码");
      expect(pool).toHaveBeenCalledTimes(1);
      expect(d.language).toBe("html");
      expect(d.source).toBe("free-pool");
      expect(req.intentThinking).toBe(false);
    } finally {
      route.mockRestore();
      pool.mockRestore();
    }
  });

  it("resolveIntent：纯寒暄规则直判，不触发副脑/免费池/网页 AI 三轮路由", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("cpp"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("", "", "local"));
    const web = useWebchatStore();
    const attach = vi.spyOn(web, "attach").mockResolvedValue(null);
    const ask = vi.spyOn(web, "brainAsk").mockResolvedValue("{}");
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      // 「你好」规则已判 chat 90：再走三轮网络兜底会卡近一分钟（免费池总预算 50s）。
      const d = await req.resolveIntent("你好");
      expect(route).not.toHaveBeenCalled();
      expect(pool).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      expect(req.intentAction?.action).toBe("chat");
      expect(req.intentThinking).toBe(false);
      expect(d).toBeTruthy();
    } finally {
      route.mockRestore();
      pool.mockRestore();
      attach.mockRestore();
      ask.mockRestore();
    }
  });

  it("resolveIntent：开发者模式 brainOnly 只问副脑，不降级免费池/网页 AI", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    // 副脑返回本地降级（source=local）：非 brainOnly 时会触发免费池，brainOnly 时绝不允许。
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("cpp", "console", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("html", "web", "free-pool"));
    const web = useWebchatStore();
    const attach = vi.spyOn(web, "attach").mockResolvedValue(null);
    const ask = vi.spyOn(web, "brainAsk").mockResolvedValue("{}");
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      // 开发者模式「直走 API」：只问副脑（API 通道），免费池/网页 AI 是儿童/专业模式专属。
      const d = await req.resolveIntent("帮我写个代码", { brainOnly: true });
      expect(route).toHaveBeenCalledTimes(1);
      expect(pool).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      expect(req.intentThinking).toBe(false);
      expect(d).toBeTruthy();
    } finally {
      route.mockRestore();
      pool.mockRestore();
      attach.mockRestore();
      ask.mockRestore();
    }
  });

  it("resolveIntent：开发者模式 API 直连即使副脑超过 3s，也不误报免费池拥挤", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    vi.useFakeTimers();
    let releaseRoute: ((v: unknown) => void) | null = null;
    const slowRoute = new Promise((resolve) => {
      releaseRoute = resolve;
    });
    const route = vi.spyOn(api, "routeIntent").mockReturnValue(slowRoute as never);
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("html", "web", "free-pool"));
    const toast = useToastStore();
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const pending = req.resolveIntent("帮我写个代码", { brainOnly: true });
      // 跨过旧的误报点（旧实现在 resolveIntent 开头无条件挂 3s 定时器）
      await vi.advanceTimersByTimeAsync(3500);
      expect(toast.items.some((t) => t.text === POOL_CONGESTED_TEXT)).toBe(false);
      expect(pool).not.toHaveBeenCalled();
      releaseRoute?.(brain("cpp", "console"));
      await pending;
      expect(toast.items.some((t) => t.text === POOL_CONGESTED_TEXT)).toBe(false);
    } finally {
      route.mockRestore();
      pool.mockRestore();
      vi.useRealTimers();
    }
  });

  it("resolveIntent：免费池真的慢（>3s）仍提示拥挤，不误杀真提示", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    vi.useFakeTimers();
    let releasePool: ((v: unknown) => void) | null = null;
    const slowPool = new Promise((resolve) => {
      releasePool = resolve;
    });
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("", "", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockReturnValue(slowPool as never);
    const attach = vi.spyOn(useWebchatStore(), "attach").mockResolvedValue(null);
    const toast = useToastStore();
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const pending = req.resolveIntent("帮我写个代码");
      await vi.advanceTimersByTimeAsync(3500);
      expect(toast.items.some((t) => t.text === POOL_CONGESTED_TEXT)).toBe(true);
      releasePool?.(freePool("html", "web", "free-pool"));
      await pending;
    } finally {
      route.mockRestore();
      pool.mockRestore();
      attach.mockRestore();
      vi.useRealTimers();
    }
  });

  it("resolveIntent：真实模型全失败时明示降级，不静默走本地规则", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("", "", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("", "", "local"));
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const d = await req.resolveIntent("帮我写个代码");
      expect(d.source).toBe("local");
      expect(d.confidence).toBe(55);
      const toast = useToastStore();
      expect(toast.items.some((t) => t.text === POOL_DEGRADED_TEXT)).toBe(true);
    } finally {
      route.mockRestore();
      pool.mockRestore();
    }
  });

  it("网页 AI 兜底：解析容错（围栏/前后解释）且非法字段返回 null", () => {
    const ok = parseWebAiIntent(
      '好的，结果如下：\n```json\n{"intent_type":"code","language":"html","ui_type":"dashboard","domain":"data","confidence":88}\n```',
    );
    expect(ok).not.toBeNull();
    expect(ok?.language).toBe("html");
    expect(ok?.ui_type).toBe("dashboard");
    expect(ok?.domain).toBe("data");
    expect(parseWebAiIntent("我不会，没结果")).toBeNull();
    expect(parseWebAiIntent('{"language":"java"}')).toBeNull();
  });

  it("decideIntent：免费池失手后由网页 AI 接管（source=web-ai）", () => {
    const d = decideIntent(
      "帮我写个程序",
      noCtx({
        brain: brain("cpp", "console", "local"),
        freePool: null,
        webAi: brain("html", "dashboard", "brain", 80, "data"),
      }),
    );
    expect(d.language).toBe("html");
    expect(d.source).toBe("web-ai");
    expect(d.ui_type).toBe("dashboard");
  });

  it("优先级：真实免费池命中时不再调用网页 AI", () => {
    const d = decideIntent(
      "帮我写个程序",
      noCtx({
        freePool: freePool("html", "dashboard", "free-pool"),
        webAi: brain("cpp", "console", "brain"),
      }),
    );
    expect(d.source).toBe("free-pool");
    expect(d.language).toBe("html");
  });

  it("resolveIntent：未挂载时先后台挂载（含开发者模式），再询问网页 AI", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("", "", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("", "", "local"));
    const webchat = useWebchatStore();
    webchat.mounted = false;
    const attach = vi.spyOn(webchat, "attach").mockImplementation(async (force?: boolean) => {
      expect(force).toBe(true);
      webchat.mounted = true;
      return null;
    });
    const ask = vi
      .spyOn(webchat, "brainAsk")
      .mockResolvedValue('{"intent_type":"code","language":"python","confidence":78}');
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const d = await req.resolveIntent("帮我写个程序");
      expect(attach).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(d.source).toBe("web-ai");
      expect(d.language).toBe("python");
    } finally {
      route.mockRestore();
      pool.mockRestore();
      attach.mockRestore();
      ask.mockRestore();
      webchat.mounted = false;
    }
  });

  it("resolveIntent：网页已挂载（用户可见）时禁止拿网页做意图分类", async () => {
    setActivePinia(createPinia());
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const route = vi.spyOn(api, "routeIntent").mockResolvedValue(brain("", "", "local"));
    const pool = vi.spyOn(api, "freePoolIntent").mockResolvedValue(freePool("", "", "local"));
    const webchat = useWebchatStore();
    webchat.mounted = true;
    const ask = vi
      .spyOn(webchat, "brainAsk")
      .mockResolvedValue(
        '{"intent_type":"code","language":"html","ui_type":"dashboard","domain":"data","confidence":82}',
      );
    try {
      const req = useRequirementStore();
      req.recentDialogue = [];
      const d = await req.resolveIntent("帮我写个程序");
      // 真机 12-06 06:14：brainAsk 会把「你是 WebToExeLhm 平台的意图理解 Agent…」
      // 直接注入用户正在看的对话，网页 AI 回一行 JSON 又被 RPA 当回复去抓 → 连抓 3 次失败中止。
      // 所以专业/儿童模式（网页用户可见）一律不走网页意图通道，退回本地规则。
      expect(ask).not.toHaveBeenCalled();
      expect(d.source).not.toBe("web-ai");
      expect(d.language).toBeTruthy();
    } finally {
      route.mockRestore();
      pool.mockRestore();
      ask.mockRestore();
      webchat.mounted = false;
    }
  });
});

describe("WHAT 功能域语义（domain）：先判「做什么」再推「怎么做」", () => {
  it("domainFromText：游戏需求 → game", () => {
    expect(domainFromText("做一个打地鼠小游戏")).toBe("game");
    expect(domainFromText("写个贪吃蛇")).toBe("game");
  });

  it("domainFromText：数据可视化大屏 → data", () => {
    expect(domainFromText("做一个数据可视化大屏")).toBe("data");
    expect(domainFromText("做个销售数据看板")).toBe("data");
  });

  it("domainFromText：爬虫（网络）优先于数据 → network（语义更具体者胜）", () => {
    expect(domainFromText("写个爬虫抓取网页数据")).toBe("network");
  });

  it("domainFromText：图像识别 → vision", () => {
    expect(domainFromText("实现一个人脸识别程序")).toBe("vision");
  });

  it("domainFromText：音频 → audio", () => {
    expect(domainFromText("写个音乐播放器")).toBe("audio");
  });

  it("domainFromText：工具 → tool", () => {
    expect(domainFromText("写个计算器")).toBe("tool");
  });

  it("domainFromText：无任何语义特征 → 空串（交回语言兜底，不硬判域）", () => {
    expect(domainFromText("写个 Hello World")).toBe("");
  });

  it("decideIntent：文本点名域最可靠，优先于副脑误判", () => {
    // 用户亲口说「打地鼠」→ game；副脑却说 data（误判）→ 文本域胜
    const d = decideIntent("做个打地鼠", noCtx({ brain: brain("html", "web", "brain", 85, "data") }));
    expect(d.domain).toBe("game");
    // 域与语言正交：即便域是 game，语言仍按既有规则（显式/副脑）决定
    expect(d.language).toBe("html");
  });

  it("decideIntent：文本无语义特征 → 用副脑域；副脑也无 → 空", () => {
    const fromBrain = decideIntent("帮我写个程序", noCtx({ brain: brain("cpp", "console", "brain", 75, "tool") }));
    expect(fromBrain.domain).toBe("tool");
    const none = decideIntent("帮我写个程序", noCtx());
    expect(none.domain).toBe("");
  });
});

describe("P2：对话上下文 + 真实对话记忆", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // node 环境无 localStorage，但 requirement store 的 state 初始化会读取 → 打桩
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
  });

  it("rememberDialogue：去重、最多保留 5 条、最新在尾", () => {
    const req = useRequirementStore();
    req.recentDialogue = [];
    [
      "写个贪吃蛇",
      "做个计算器",
      "写个贪吃蛇", // 重复 → 去重
      "做数据大屏",
      "写爬虫",
      "做音乐播放器",
    ].forEach((x) => req.rememberDialogue(x));
    expect(req.recentDialogue).toHaveLength(5);
    expect(req.recentDialogue[req.recentDialogue.length - 1]).toBe("做音乐播放器");
    expect(req.recentDialogue.filter((x) => x === "写个贪吃蛇")).toHaveLength(1);
  });

  it("rememberDialogue：空/空白文本忽略，不污染历史", () => {
    const req = useRequirementStore();
    req.recentDialogue = [];
    req.rememberDialogue("   ");
    expect(req.recentDialogue).toHaveLength(0);
  });

  it("memoryDominantLanguage：最近对话主题参与加权（真实对话记忆）", () => {
    // 无技能偏好，仅靠最近 3 条网页/大屏对话 → 记忆主导 html
    expect(memoryDominantLanguage(["做个销售大屏", "写个网页", "做数据看板"])).toBe("html");
    // 最近对话混合 C++/网页 → 无绝对多数 → null（不硬套先验）
    expect(memoryDominantLanguage(["写个控制台", "做个大屏"])).toBe(null);
    // 空主题 → 只按技能偏好（原行为），样本不足 → null
    expect(memoryDominantLanguage([])).toBe(null);
  });
});

describe("P3：分维置信度（language/domain/ui_type 独立校准）", () => {
  it("显式点名：语言维拉满；WHAT 域无词则如实低分", () => {
    const d = decideIntent("用 C++ 写个控制台程序", noCtx());
    expect(d.confidence).toBe(90);
    expect(d.language_conf).toBe(95);
    expect(d.domain_conf).toBe(30); // 文本无功能域词 → WHAT 未知
    expect(d.ui_type_conf).toBe(92);
  });

  it("显式点名 + 功能域词：domain_conf 拉满（先判做什么）", () => {
    const d = decideIntent("用 HTML 写个数据大屏", noCtx());
    expect(d.domain).toBe("data");
    expect(d.domain_conf).toBe(95);
    expect(d.ui_type_conf).toBe(92);
  });

  it("本地兜底：语言 60 / 域 30（WHAT 未知）/ 形态按默认", () => {
    const d = decideIntent("帮我写个代码", noCtx());
    expect(d.confidence).toBe(55);
    expect(d.language_conf).toBe(60);
    expect(d.domain_conf).toBe(30);
    expect(d.ui_type_conf).toBeGreaterThanOrEqual(40);
  });

  it("副脑透传：语言维跟随副脑置信度", () => {
    const d = decideIntent("做个东西", noCtx({ brain: brain("cpp", "console", "brain", 88) }));
    expect(d.language_conf).toBe(88);
    expect(d.confidence).toBe(88);
  });

  it("记忆唤醒：语言维 80、聚合 75（不打断）", () => {
    const d = decideIntent("帮我写个程序", noCtx({ memoryLang: "cpp" }));
    expect(d.language_conf).toBe(80);
    expect(d.confidence).toBe(75);
  });
});
