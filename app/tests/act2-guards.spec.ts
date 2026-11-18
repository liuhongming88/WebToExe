// V8.4 第二幕（能力缺口感知 / 代码图谱）真机验收回归：
//   C1 图谱需求必须走本地 MCP 预设（确定性通道），不能甩给远端 API 后静默超时
//   C2 查询词要贴合用户问题（"依赖关系最复杂" → dependency），不能永远 state store
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("C1 图谱需求走本地 MCP", () => {
  const layout = src("src/components/layout/MainLayout.vue");

  it("命中图谱需求时先调 runMcpIntent", () => {
    const idx = layout.indexOf("if (MCP_INTENT_RE.test(text))");
    expect(idx).toBeGreaterThan(0);
    const seg = layout.slice(idx, idx + 1200);
    expect(seg).toContain("orchestrator.runMcpIntent(text)");
  });

  it("MCP 通道失败才回退工具循环，并且明确报出来", () => {
    const idx = layout.indexOf("if (MCP_INTENT_RE.test(text))");
    const seg = layout.slice(idx, idx + 1200);
    expect(seg).toContain("本地 MCP 通道未完成");
    expect(seg).toContain("startOrchestrator");
  });
});

describe("C2 图谱查询词贴合问题", () => {
  const orch = src("src/stores/orchestrator.ts");

  it("依赖/耦合/复杂度类问题映射到 dependency", () => {
    expect(orch).toMatch(/依赖\|dependency/);
  });

  it("原有 tool loop / plugin 路由未被破坏", () => {
    const seg = orch.slice(orch.indexOf("const query ="), orch.indexOf("const query =") + 700);
    expect(seg).toContain("tool loop");
    expect(seg).toContain("plugin loading");
  });
});
