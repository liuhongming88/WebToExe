// @vitest-environment jsdom
// 记忆门禁：事件日志 append-only、BM25 召回、警告生成与「不误报」红线。
import { beforeEach, describe, expect, it } from "vitest";
import {
  appendMemoryEvent,
  checkMemoryGate,
  EVENT_CAP,
  MEMORY_EVENT_KEY,
  persistMemoryEvents,
  readMemoryEvents,
  rankMemoryEvents,
  tokenize,
  type MemoryEvent,
  type MemoryEventKind,
} from "../src/utils/memoryGate";

function ev(
  kind: MemoryEventKind,
  text: string,
  project?: string,
  ts = Date.now(),
): MemoryEvent {
  return appendMemoryEvent([], { kind, text, project, ts })[0];
}

beforeEach(() => {
  localStorage.clear();
});

describe("记忆门禁 · 分词", () => {
  it("英文标识符与路径保留整体，同时拆出可匹配的片段", () => {
    const tokens = tokenize("main.cpp:12 undefined reference to `foo'");
    expect(tokens).toContain("main.cpp");
    expect(tokens).toContain("main");
    expect(tokens).toContain("undefined");
    expect(tokens).toContain("foo");
  });

  it("中文按 bigram 切分（贪吃蛇 → 贪吃 / 吃蛇）", () => {
    const tokens = tokenize("写一个贪吃蛇游戏");
    expect(tokens).toContain("贪吃");
    expect(tokens).toContain("吃蛇");
    // 高频无信息词被剔除，避免「一个任务」就误命中
    expect(tokens).not.toContain("一个");
    expect(tokens).not.toContain("任务");
  });
});

describe("记忆门禁 · 命中与不误报", () => {
  it("同类历史失败会被召回，警告带失败类型与脆弱文件", () => {
    const events = [
      ev(
        "issue",
        "任务失败：C++ 控制台程序编译｜原因：main.cpp:12 undefined reference to `foo'",
        "D:/proj",
      ),
    ];
    const gate = checkMemoryGate(
      events,
      "写一个 C++ 控制台程序，链接时报 undefined reference to foo，检查 main.cpp",
      { project: "D:/proj" },
    );
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("【记忆门禁");
    expect(gate.warning).toContain("[失败]");
    expect(gate.warning).toContain("main.cpp");
    expect(gate.warning).toContain("历史脆弱文件");
    expect(gate.fragileFiles.join()).toContain("main.cpp");
  });

  it("完全无关的任务不报警（不是关键词随便碰一下就命中）", () => {
    const events = [
      ev("issue", "任务失败：main.cpp undefined reference to `foo'", "D:/proj"),
    ];
    const gate = checkMemoryGate(events, "做一个打地鼠网页小游戏，要有计分和动画", {
      project: "D:/proj",
    });
    expect(gate.matched).toBe(false);
    expect(gate.warning).toBe("");
    expect(gate.hits).toHaveLength(0);
  });

  it("项目隔离：A 项目的翻车经验不会泄漏到 B 项目", () => {
    const events = [ev("issue", "main.cpp undefined reference to `foo'", "D:/proj-a")];
    const gate = checkMemoryGate(events, "main.cpp undefined reference to foo", {
      project: "D:/proj-b",
    });
    expect(gate.matched).toBe(false);
  });

  it("全局事件（无项目）对所有项目生效", () => {
    const events = [ev("fix", "undefined reference to `foo' → 补 foo 实现")];
    const gate = checkMemoryGate(events, "链接报 undefined reference to foo", {
      project: "D:/any",
    });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("[修复]");
  });

  it("命中条数受 limit 限制，按相关度取前 N 条", () => {
    const events = Array.from({ length: 6 }, (_, i) =>
      ev("issue", `main.cpp undefined reference to \`foo\`（第 ${i} 次）`, "D:/proj", Date.now() + i),
    );
    const gate = checkMemoryGate(events, "main.cpp undefined reference to foo", {
      project: "D:/proj",
      limit: 3,
    });
    expect(gate.hits).toHaveLength(3);
    expect(gate.warning.split("\n").filter((l) => l.startsWith("- [")).length).toBe(3);
  });

  it("同一批命中里既有失败又有修复时，把有效修复附在失败后面", () => {
    const events = [
      ev("issue", "undefined reference to `foo'", "D:/proj"),
      ev("fix", "undefined reference to `foo' → 在 foo.cpp 补上 foo 的定义", "D:/proj"),
    ];
    const gate = checkMemoryGate(events, "编译报 undefined reference to foo", {
      project: "D:/proj",
    });
    expect(gate.matched).toBe(true);
    expect(gate.warning).toContain("历史有效修复");
  });

  it("空查询 / 空日志直接返回未命中，不抛错", () => {
    expect(checkMemoryGate([], "任何任务").matched).toBe(false);
    expect(checkMemoryGate([ev("issue", "x.cpp 编译失败", "D:/p")], "").matched).toBe(false);
  });
});

describe("记忆门禁 · 事件日志 append-only", () => {
  it("只追加：新事件在前，超过上限淘汰最旧", () => {
    let events: MemoryEvent[] = [];
    for (let i = 0; i < EVENT_CAP + 5; i++) {
      events = appendMemoryEvent(events, {
        kind: "note",
        text: `事件 ${i}`,
        ts: 1000 + i,
      });
    }
    expect(events).toHaveLength(EVENT_CAP);
    expect(events[0].text).toBe(`事件 ${EVENT_CAP + 4}`);
    expect(events.some((e) => e.text === "事件 0")).toBe(false);
  });

  it("空文本不产生事件", () => {
    const before = [ev("note", "保留", undefined)];
    const after = appendMemoryEvent(before, { kind: "note", text: "   " });
    expect(after).toHaveLength(1);
    expect(after[0].text).toBe("保留");
  });

  it("落盘 / 读取往返一致；损坏数据按空日志处理", () => {
    const events = [ev("decision", "不引入向量库，改用 BM25", "D:/p")];
    persistMemoryEvents(events);
    expect(readMemoryEvents()).toHaveLength(1);
    expect(readMemoryEvents()[0].text).toContain("BM25");

    localStorage.setItem(MEMORY_EVENT_KEY, "{not-json");
    expect(readMemoryEvents()).toEqual([]);

    localStorage.setItem(MEMORY_EVENT_KEY, JSON.stringify([{ kind: "unknown" }]));
    expect(readMemoryEvents()).toEqual([]);
  });

  it("项目路径归一化：大小写 / 反斜杠 / 尾斜杠视为同一项目", () => {
    const events = [ev("issue", "main.cpp undefined reference to foo", "D:\\Proj\\")];
    const ranked = rankMemoryEvents(events, "main.cpp undefined reference foo", {
      project: "d:/proj",
    });
    expect(ranked).toHaveLength(1);
  });
});
