// Obscura on-demand 核心技能：默认不进系统提示词，只在「抓取失败 / 批量抓取」意图下 load_tool 唤醒。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  executeTool,
  getTool,
  onDemandToolSummaries,
  toolSchemasForModel,
} from "../src/stores/toolRegistry";

describe("obscura_fetch（内置无头浏览器）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("默认不注入：tier 是 on-demand，core-only 下发里没有它", () => {
    expect(getTool("obscura_fetch")?.tier).toBe("on-demand");
    const names = toolSchemasForModel({ disclosed: new Set() }).map((s) => s.function.name);
    expect(names).not.toContain("obscura_fetch");
    expect(onDemandToolSummaries()).toContain("obscura_fetch");
  });

  it("摘要行承载唤醒策略：抓取失败 / 批量抓取", () => {
    const brief = onDemandToolSummaries()
      .split("\n")
      .find((l) => l.includes("obscura_fetch"));
    expect(brief).toBeTruthy();
    expect(brief).toMatch(/抓取失败/);
    expect(brief).toMatch(/批量/);
    // 摘要不展开参数定义（省 Token）
    expect(brief).not.toContain("properties");
  });

  it("load_tool 展开后进入下发列表，且参数与用户口径一致", async () => {
    const disclosed = new Set<string>();
    const r = await executeTool(
      { name: "load_tool", args: { name: "obscura_fetch" } },
      { disclosedTools: disclosed },
    );
    expect(r.ok).toBe(true);
    const schema = (r.data as { schema: { function: { parameters: { properties: object; required: string[] } } } })
      .schema;
    expect(Object.keys(schema.function.parameters.properties)).toEqual(
      expect.arrayContaining(["url", "wait_for_selector", "extract_js"]),
    );
    expect(schema.function.parameters.required).toContain("url");
    expect(disclosed.has("obscura_fetch")).toBe(true);
    expect(toolSchemasForModel({ disclosed }).map((s) => s.function.name)).toContain("obscura_fetch");
  });

  it("非 http/https 直接 BAD_ARGS：不浪费一次子进程起停", async () => {
    const r = await executeTool(
      { name: "obscura_fetch", args: { url: "file:///C:/secret.html" } },
      {},
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
    expect(r.error?.context?.suggestion).toContain("fetch_url_text");
  });
});
