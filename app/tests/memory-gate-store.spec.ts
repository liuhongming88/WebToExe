// @vitest-environment jsdom
// 记忆门禁 store 接线：事件落盘、项目隔离、踩坑修复自动写入事件日志。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const REMEMBER_FIX = vi.hoisted(() => vi.fn(async () => 1));
const LOAD = vi.hoisted(() => vi.fn(async () => ({ env: [], prefs: [], fixes: [] })));
const CHAT_WITH_TOOLS = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, content: "[]", tool_calls: [], model: "" })),
);
const EMBED_TEXTS = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("未配置嵌入模型");
  }),
);

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    memoryLoad: LOAD,
    memoryRememberFix: REMEMBER_FIX,
    memoryRememberPref: vi.fn(),
    memoryCaptureEnv: vi.fn(),
    memoryRemovePref: vi.fn(),
    memoryRemoveFix: vi.fn(),
    memoryRemoveEnv: vi.fn(),
    memoryClear: vi.fn(),
    chatWithTools: CHAT_WITH_TOOLS,
    embedTexts: EMBED_TEXTS,
  },
}));

import { useMemoryStore } from "../src/stores/memory";
import { MEMORY_EVENT_KEY } from "../src/utils/memoryGate";

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  REMEMBER_FIX.mockClear();
  CHAT_WITH_TOOLS.mockClear();
  EMBED_TEXTS.mockClear();
});

describe("记忆门禁 · store 接线", () => {
  it("appendEvent 落盘，并能被 gate 检索到", () => {
    const m = useMemoryStore();
    m.appendEvent("issue", "main.cpp undefined reference to `foo'", {
      project: "D:/proj",
      outcome: "failed",
    });
    expect(JSON.parse(localStorage.getItem(MEMORY_EVENT_KEY) || "[]")).toHaveLength(1);

    const gate = m.gate("编译 main.cpp 报 undefined reference to foo", { project: "D:/proj" });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[失败]");
  });

  it("门禁按项目隔离：B 项目拿不到 A 项目的失败记忆", () => {
    const m = useMemoryStore();
    m.appendEvent("issue", "main.cpp undefined reference to `foo'", { project: "D:/proj-a" });
    expect(m.gate("main.cpp undefined reference foo", { project: "D:/proj-b" }).matched).toBe(false);
  });

  it("空文本不写事件（不给日志制造噪音）", () => {
    const m = useMemoryStore();
    m.appendEvent("note", "   ");
    expect(m.events).toHaveLength(0);
    expect(localStorage.getItem(MEMORY_EVENT_KEY)).toBeNull();
  });

  it("rememberFix 成功后自动追加 fix 事件（门禁可直接召回修复）", async () => {
    const m = useMemoryStore();
    await m.rememberFix("main.cpp:12: undefined reference to `foo'", "补 foo 的定义");
    expect(REMEMBER_FIX).toHaveBeenCalledTimes(1);
    const fix = m.events.find((e) => e.kind === "fix");
    expect(fix).toBeTruthy();
    expect(fix?.text).toContain("补 foo 的定义");
    expect(fix?.outcome).toBe("succeeded");
  });

  it("rememberFix 落盘失败时不写事件（避免记下未生效的修复）", async () => {
    REMEMBER_FIX.mockRejectedValueOnce(new Error("disk full"));
    const m = useMemoryStore();
    await m.rememberFix("a.cpp:1: error: x", "某个修复");
    expect(m.events).toHaveLength(0);
  });
});

describe("记忆门禁 · 语义重排（gateSemantic）", () => {
  it("候选 ≤3 条时不调 LLM，直接返回 BM25 结果（省成本）", async () => {
    const m = useMemoryStore();
    m.appendEvent("issue", "main.cpp undefined reference to `foo'", {
      project: "D:/proj",
      outcome: "failed",
    });
    const gate = await m.gateSemantic("编译 main.cpp 报 undefined reference to foo", {
      project: "D:/proj",
    });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[失败]");
    expect(CHAT_WITH_TOOLS).not.toHaveBeenCalled();
  });

  it("LLM 不可用时降级回 BM25（只告警不阻断）", async () => {
    CHAT_WITH_TOOLS.mockResolvedValueOnce({ ok: false, content: "", tool_calls: [], model: "" });
    const m = useMemoryStore();
    for (let i = 0; i < 4; i++) {
      m.appendEvent("issue", `main.cpp undefined reference to foo（第 ${i} 次）`, {
        project: "D:/proj",
      });
    }
    const gate = await m.gateSemantic("编译 main.cpp undefined reference foo", {
      project: "D:/proj",
    });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[失败]");
    expect(CHAT_WITH_TOOLS).toHaveBeenCalledTimes(1);
  });

  it("LLM 判定候选全不相关时返回未命中（宁可少报不误报）", async () => {
    CHAT_WITH_TOOLS.mockResolvedValueOnce({ ok: true, content: "[]", tool_calls: [], model: "" });
    const m = useMemoryStore();
    for (let i = 0; i < 4; i++) {
      m.appendEvent("issue", `main.cpp undefined reference to foo（第 ${i} 次）`, {
        project: "D:/proj",
      });
    }
    const gate = await m.gateSemantic("编译 main.cpp undefined reference foo", {
      project: "D:/proj",
    });
    expect(gate.matched).toBe(false);
    expect(gate.hits).toHaveLength(0);
  });

  it("BM25 零命中时兜底召回：完全换说法也能捞回相关记忆", async () => {
    CHAT_WITH_TOOLS.mockResolvedValueOnce({ ok: true, content: "[0]", tool_calls: [], model: "" });
    const m = useMemoryStore();
    m.appendEvent("issue", "游戏存档系统崩溃", { project: "D:/proj", outcome: "failed" });
    // query「做一个贪吃蛇」与「游戏存档系统崩溃」完全无关键词重叠 → BM25 零命中 → 触发兜底
    const gate = await m.gateSemantic("做一个贪吃蛇", { project: "D:/proj" });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[失败]");
    expect(CHAT_WITH_TOOLS).toHaveBeenCalledTimes(1);
  });

  it("兜底召回 LLM 判空时返回未命中", async () => {
    CHAT_WITH_TOOLS.mockResolvedValueOnce({ ok: true, content: "[]", tool_calls: [], model: "" });
    const m = useMemoryStore();
    m.appendEvent("issue", "游戏存档系统崩溃", { project: "D:/proj" });
    const gate = await m.gateSemantic("做一个贪吃蛇", { project: "D:/proj" });
    expect(gate.matched).toBe(false);
  });
});

describe("记忆门禁 · 向量召回（gateSemantic 第 0 步）", () => {
  it("向量召回命中时直接返回，不再走 BM25 / LLM", async () => {
    EMBED_TEXTS.mockResolvedValueOnce([
      [1, 0, 0], // query 向量
      [1, 0, 0], // 候选事件向量（与 query 相同 → cos=1）
    ]);
    const m = useMemoryStore();
    m.appendEvent("issue", "游戏存档系统崩溃", { project: "D:/proj", outcome: "failed" });
    // query 与事件完全无关键词重叠（BM25 必零命中），但向量召回能靠语义捞回
    const gate = await m.gateSemantic("做一个贪吃蛇", { project: "D:/proj" });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[失败]");
    expect(CHAT_WITH_TOOLS).not.toHaveBeenCalled();
  });

  it("向量不可用（未配置）时降级走 BM25 + 兜底链路", async () => {
    EMBED_TEXTS.mockRejectedValueOnce(new Error("未配置嵌入模型"));
    CHAT_WITH_TOOLS.mockResolvedValueOnce({ ok: true, content: "[0]", tool_calls: [], model: "" });
    const m = useMemoryStore();
    m.appendEvent("issue", "游戏存档系统崩溃", { project: "D:/proj", outcome: "failed" });
    const gate = await m.gateSemantic("做一个贪吃蛇", { project: "D:/proj" });
    expect(gate.matched).toBe(true); // 兜底召回捞回
    expect(CHAT_WITH_TOOLS).toHaveBeenCalledTimes(1);
  });

  it("向量返回与输入条数不符时降级（不误报）", async () => {
    EMBED_TEXTS.mockResolvedValueOnce([[1, 0]]); // 少一个候选向量
    const m = useMemoryStore();
    m.appendEvent("issue", "游戏存档系统崩溃", { project: "D:/proj", outcome: "failed" });
    const gate = await m.gateSemantic("做一个贪吃蛇", { project: "D:/proj" });
    expect(gate.matched).toBe(false); // 响应异常 → 降级 → BM25 零命中 + 兜底判空
  });
});
