import { describe, it, expect } from "vitest";
import {
  shouldApplyGraphify,
  shouldApplyArchify,
  mcpMountForIntent,
  MCP_MOUNT_INTENTS,
} from "../src/utils/engineeringIntelligence";

describe("engineeringIntelligence · Graphify / Archify 意图", () => {
  it("Graphify：命中代码图谱/调用关系", () => {
    expect(shouldApplyGraphify({ requirement: "分析这个项目的调用关系" })).toBe(true);
    expect(shouldApplyGraphify({ requirement: "看下核心依赖" })).toBe(true);
    expect(shouldApplyGraphify({ requirement: "帮我画个架构图" })).toBe(false);
  });

  it("Graphify：空需求不命中", () => {
    expect(shouldApplyGraphify({ requirement: "" })).toBe(false);
  });

  it("Archify：仅 HTML 产物且命中图解/架构词", () => {
    expect(shouldApplyArchify({ language: "html", requirement: "画一张架构图" })).toBe(true);
    expect(shouldApplyArchify({ language: "html", requirement: "解释依赖流程" })).toBe(true);
  });

  it("Archify：非 HTML 或非图解词不命中", () => {
    expect(shouldApplyArchify({ language: "cpp", requirement: "画架构图" })).toBe(false);
    expect(shouldApplyArchify({ language: "html", requirement: "写个登录页" })).toBe(false);
  });
});

describe("engineeringIntelligence · 第4条 MCP 动态挂载意图", () => {
  it("命中 PDF 处理 → 自动展开 dsh_market_search + invoke_plugin", () => {
    const r = mcpMountForIntent("帮我解析这个 PDF 文件提取表格");
    expect(r.label).toBe("PDF 处理");
    expect(r.tools).toEqual(["dsh_market_search", "invoke_plugin"]);
  });

  it("命中 Excel/表格 → 展开社区 MCP 技能", () => {
    const r = mcpMountForIntent("读一下 data.xlsx 的数据透视");
    expect(r.label).toBe("表格处理");
    expect(r.tools).toContain("invoke_plugin");
  });

  it("命中浏览器自动化 → 额外展开 force_extract_web", () => {
    const r = mcpMountForIntent("批量抓取这些网页，走无头浏览器");
    expect(r.label).toContain("浏览器");
    expect(r.tools).toContain("force_extract_web");
  });

  it("未命中高级需求 → 不展开任何工具（保持原样）", () => {
    expect(mcpMountForIntent("写一个打地鼠游戏")).toEqual({ tools: [], label: "" });
  });

  it("空需求 / 纯代码需求不误伤", () => {
    expect(mcpMountForIntent("")).toEqual({ tools: [], label: "" });
    expect(mcpMountForIntent("修复 main.cpp 的编译错误")).toEqual({ tools: [], label: "" });
  });

  it("意图表工具名都在 on-demand 白名单语义内（不出现 load_tool 本身）", () => {
    for (const it of MCP_MOUNT_INTENTS) {
      expect(it.tools.length).toBeGreaterThan(0);
      expect(it.tools).not.toContain("load_tool");
    }
  });
});
