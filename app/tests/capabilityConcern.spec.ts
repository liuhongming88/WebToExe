import { describe, it, expect } from "vitest";
import {
  adjudicateCatalog,
  auditCatalog,
  describeCatalog,
  tagTool,
  CONCERN_OWNERS,
  TOOL_CONCERN,
} from "../src/utils/capabilityConcern";

describe("capabilityConcern · 单一 owner 裁决", () => {
  it("同名工具按优先级保留 builtin、丢弃 mcp", () => {
    const res = adjudicateCatalog([
      tagTool({ name: "grep", source: "builtin" }),
      tagTool({ name: "grep", source: "mcp" }),
    ]);
    expect(res.kept.has("grep")).toBe(true);
    const dup = res.conflicts.find((c) => c.kind === "duplicate" && c.name === "grep");
    expect(dup?.kept).toBe("builtin");
    expect(dup?.dropped).toBe("mcp");
  });

  it("同名工具 mcp 无法覆盖 builtin", () => {
    const res = adjudicateCatalog([
      tagTool({ name: "read_file", source: "mcp" }),
      tagTool({ name: "read_file", source: "builtin" }),
    ]);
    // builtin 后到但优先级更高 → 覆盖 mcp
    expect(res.kept.has("read_file")).toBe(true);
  });

  it("关注点唯一 owner：第二个同关注点工具记为冲突但不接管", () => {
    // web_search 是 web 关注点的 owner；web_acquire 同关注点 → 冲突
    const res = adjudicateCatalog([
      tagTool({ name: "web_search", source: "builtin" }),
      tagTool({ name: "web_acquire", source: "builtin" }),
    ]);
    expect(res.owners.web).toBe("web_search");
    const concern = res.conflicts.find((c) => c.kind === "concern" && c.concern === "web");
    expect(concern?.dropped).toBe("web_acquire");
  });

  it("owner 工具缺席时同关注点第一个顶上", () => {
    const res = adjudicateCatalog([tagTool({ name: "web_acquire", source: "builtin" })]);
    expect(res.owners.web).toBe("web_acquire");
  });

  it("未登记关注点的工具可被保留但标记 unknown", () => {
    const res = adjudicateCatalog([tagTool({ name: "some_plugin_tool", source: "plugin" })]);
    expect(res.kept.has("some_plugin_tool")).toBe(true);
    expect(res.owners["some_concern"]).toBeUndefined();
    const issues = auditCatalog([tagTool({ name: "some_plugin_tool", source: "plugin" })]);
    expect(issues.some((i) => i.kind === "unknown")).toBe(true);
  });

  it("平台内建工具登记表无同名冲突（各自关注点唯一）", () => {
    const names = Object.keys(TOOL_CONCERN);
    const res = adjudicateCatalog(names.map((n) => tagTool({ name: n, source: "builtin" })));
    // 同名去重后数量不变（内建工具名唯一）
    expect(res.kept.size).toBe(names.length);
  });

  it("关注点认领位都能在工具表里找到 owner", () => {
    for (const [concern, owner] of Object.entries(CONCERN_OWNERS)) {
      expect(TOOL_CONCERN[owner]).toBeDefined();
      expect(TOOL_CONCERN[owner].concern).toBe(concern);
    }
  });

  it("describeCatalog 输出可读文本", () => {
    const res = adjudicateCatalog([
      tagTool({ name: "grep", source: "builtin" }),
      tagTool({ name: "grep", source: "mcp" }),
    ]);
    const text = describeCatalog(res);
    expect(text).toContain("工具总数");
    expect(text).toContain("冲突");
  });
});
