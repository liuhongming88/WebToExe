// 会话结论蒸馏（sessionDigest）单测：
// 只沉淀「已经定下来」的口径，未定/建议/失败会话一律不沉淀。
import { describe, expect, it } from "vitest";
import {
  conclusionKey,
  digestSession,
  sameTopic,
  splitSentences,
} from "../src/utils/sessionDigest";
import { appendMemoryEvent, checkMemoryGate, type MemoryEvent } from "../src/utils/memoryGate";

const base = { user: "", ok: true as const };

describe("会话结论蒸馏", () => {
  it("最终答复里定下来的口径 → 抽成 decision 结论", () => {
    const out = digestSession({
      ...base,
      user: "链接方式怎么选",
      content: "最终定为 MinGW-w64 静态链接，以后都不再引入第三方库。",
    });
    expect(out.length).toBe(1);
    expect(out[0].kind).toBe("decision");
    expect(out[0].text).toContain("静态链接");
    expect(out[0].key.length).toBeGreaterThan(0);
  });

  it("未定 / 建议 / 假设一律不沉淀（把犹豫当结论是最贵的错误）", () => {
    const out = digestSession({
      ...base,
      content: "建议可以考虑改用 CMake，如果你觉得合适是否要统一一下？",
    });
    expect(out).toEqual([]);
  });

  it("需求原文里的长期偏好 → 抽成 preference 结论", () => {
    const out = digestSession({
      ...base,
      user: "以后都统一用深色主题，字号默认放大 20%",
    });
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].kind).toBe("preference");
    expect(out[0].confidence).toBeLessThan(0.9); // 偏好置信度低于决策
  });

  it("失败会话不产出结论（失败只进 issue，不进结论）", () => {
    const out = digestSession({
      user: "以后都统一用深色主题",
      ok: false,
      content: "最终定为深色主题。",
    });
    expect(out).toEqual([]);
  });

  it("库里已有同一件事 → 不重复沉淀", () => {
    const out = digestSession({
      ...base,
      content: "最终定为 MinGW-w64 静态链接。",
      existing: [{ text: "最终定为 MinGW-w64 静态链接，不再引入第三方库" }],
    });
    expect(out).toEqual([]);
  });

  it("单次产出受 limit 限制，且按置信度排序", () => {
    const out = digestSession({
      ...base,
      user: "以后都统一用深色主题",
      content: "最终定为静态链接，不再引入第三方库。改用 CMake 构建。",
      limit: 1,
    });
    expect(out.length).toBe(1);
    expect(out[0].kind).toBe("decision"); // 决策优先于偏好
  });

  it("句子切分与同话题判定是确定性的", () => {
    expect(splitSentences("改成了 A 方案。还有别的吗！")).toEqual(["改成了 A 方案", "还有别的吗"]);
    expect(sameTopic("最终定为静态链接", "最终定为静态链接")).toBe(true);
    expect(sameTopic("最终定为静态链接", "整个界面换成深色")).toBe(false);
    expect(conclusionKey("最终定为静态链接")).toBe(conclusionKey("最终定为静态链接"));
  });
});

describe("结论进入记忆门禁", () => {
  const mk = (over: Partial<MemoryEvent> & Pick<MemoryEvent, "id" | "text">): MemoryEvent => ({
    kind: "conclusion",
    ts: Date.now(),
    ...over,
  });

  it("结论优先注入，且被取代的旧结论不再召回", () => {
    const events: MemoryEvent[] = [
      mk({ id: "c2", text: "最终定为静态链接方案", key: "k1", supersedes: "c1", ts: Date.now() }),
      mk({ id: "c1", text: "最终定为动态链接方案", key: "k1", ts: Date.now() - 1000 }),
      { id: "i1", kind: "issue", text: "静态链接编译报错 undefined reference", ts: Date.now() - 2000 },
    ];
    const gate = checkMemoryGate(events, "静态链接 编译", { limit: 5 });
    expect(gate.matched).toBe(true);
    const joined = gate.warning;
    expect(joined).toContain("[结论]");
    expect(joined).not.toContain("动态链接方案"); // 旧口径已失效
  });

  it("appendMemoryEvent 会保留 key / supersedes 字段", () => {
    const next = appendMemoryEvent([], {
      kind: "conclusion",
      text: "最终定为静态链接",
      key: "k1",
      supersedes: "old-id",
    });
    expect(next[0].kind).toBe("conclusion");
    expect(next[0].key).toBe("k1");
    expect(next[0].supersedes).toBe("old-id");
  });
});
