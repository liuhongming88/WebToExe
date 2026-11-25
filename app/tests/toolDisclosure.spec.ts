// 渐进式工具披露：core 全量下发，on-demand 只给摘要，load_tool 展开后下一轮才下发完整 schema。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  executeTool,
  getTool,
  listTools,
  onDemandToolSummaries,
  toolSchemasForModel,
} from "../src/stores/toolRegistry";

describe("tool tier 分层", () => {
  // isToolAvailable 会读 devmode store（源码自举开关），必须先装 Pinia
  beforeEach(() => setActivePinia(createPinia()));

  it("核心工具是 core，重/低频工具是 on-demand", () => {
    expect(getTool("write_file")?.tier).toBe("core");
    expect(getTool("compile")?.tier).toBe("core");
    expect(getTool("finish")?.tier).toBe("core");
    expect(getTool("load_tool")?.tier).toBe("core");
    expect(getTool("install_env")?.tier).toBe("on-demand");
    expect(getTool("analyze_ui_style")?.tier).toBe("on-demand");
    expect(getTool("build")?.tier).toBe("on-demand");
  });

  it("所有工具都有 tier（不存在未定义）", () => {
    for (const t of listTools()) expect(["core", "on-demand"]).toContain(t.tier);
  });

  it("不传 disclosed 时退化为全量下发（老调用方兼容）", () => {
    const all = toolSchemasForModel();
    const names = all.map((s) => s.function.name);
    expect(names).toContain("install_env");
    expect(names).toContain("analyze_ui_style");
  });

  it("传空 disclosed 时只下发 core 工具", () => {
    const names = toolSchemasForModel({ disclosed: new Set() }).map((s) => s.function.name);
    expect(names).toContain("write_file");
    expect(names).toContain("compile");
    expect(names).not.toContain("install_env");
    expect(names).not.toContain("build");
  });

  it("on-demand 工具摘要是一行一项，且不含参数定义", () => {
    const text = onDemandToolSummaries();
    expect(text).toContain("install_env");
    expect(text.split("\n").every((l) => l.startsWith("- ") || !l)).toBe(true);
    expect(text).not.toContain("properties");
  });

  it("披露后 Token 成本下降：core-only schema 明显小于全量", () => {
    const full = JSON.stringify(toolSchemasForModel()).length;
    const coreOnly = JSON.stringify(toolSchemasForModel({ disclosed: new Set() })).length;
    expect(coreOnly).toBeLessThan(full * 0.8);
  });

  it("步骤白名单同时裁剪 schema 与按需工具摘要", () => {
    const allowedTools = new Set(["list_dir", "read_file", "grep", "finish"]);
    const names = toolSchemasForModel({ role: "research", allowedTools }).map((s) => s.function.name);
    expect(new Set(names)).toEqual(allowedTools);
    expect(names).not.toContain("open_project");
    expect(onDemandToolSummaries(new Set(), allowedTools)).toBe("");
  });

  it("执行层拒绝白名单外的 open_project，并锁定绝对路径读取", async () => {
    const denied = await executeTool(
      { name: "open_project", args: { path: "D:/other" } },
      { root: "D:/analysis", rootLocked: true, allowedTools: new Set(["read_file"]) },
    );
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe("TOOL_DENIED");

    const escaped = await executeTool(
      { name: "read_file", args: { path: "D:/other/secret.ts" } },
      { root: "D:/analysis", rootLocked: true },
    );
    expect(escaped.ok).toBe(false);
    expect(escaped.error?.code).toBe("BAD_ARGS");
    expect(escaped.error?.message).toContain("根目录已锁定");
  });
});

describe("force_extract_web（底层暴力抓取）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("是 on-demand 工具，不占常驻 schema", () => {
    expect(getTool("force_extract_web")?.tier).toBe("on-demand");
    const names = toolSchemasForModel({ disclosed: new Set() }).map((s) => s.function.name);
    expect(names).not.toContain("force_extract_web");
    expect(onDemandToolSummaries()).toContain("force_extract_web");
  });

  it("注入 forceExtract 后调用成功并回传说明", async () => {
    let called = 0;
    const r = await executeTool(
      { name: "force_extract_web", args: { reason: "HTML 缺少 </html>" } },
      {
        forceExtract: async () => {
          called++;
          return { ok: true };
        },
      },
    );
    expect(called).toBe(1);
    expect(r.ok).toBe(true);
    expect(String((r.data as { note: string }).note)).toContain("强制抓取");
  });

  it("没有注入通道时明确返回 TOOL_UNAVAILABLE（纯 API 模式）", async () => {
    const r = await executeTool({ name: "force_extract_web", args: {} }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("TOOL_UNAVAILABLE");
    expect(r.error?.context?.suggestion).toContain("write_file");
  });

  it("抓取失败时禁止盲目重试：错误里明确给出改道建议", async () => {
    const r = await executeTool(
      { name: "force_extract_web", args: {} },
      { forceExtract: async () => ({ ok: false, note: "页面没有完整代码块" }) },
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("EXEC_FAILED");
    expect(r.error?.message).toContain("没有完整代码块");
    expect(r.error?.context?.suggestion).toContain("不要重复调用");
  });

  it("reason 可选：缺省也能调用", async () => {
    const r = await executeTool(
      { name: "force_extract_web", args: {} },
      { forceExtract: async () => ({ ok: true }) },
    );
    expect(r.ok).toBe(true);
  });
});

describe("load_tool", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("展开 on-demand 工具：返回完整 schema 并记入 disclosed", async () => {
    const disclosed = new Set<string>();
    const r = await executeTool({ name: "load_tool", args: { name: "install_env" } }, { disclosedTools: disclosed });
    expect(r.ok).toBe(true);
    const data = r.data as { name: string; tier: string; schema: { function: { parameters: unknown } } };
    expect(data.name).toBe("install_env");
    expect(data.tier).toBe("on-demand");
    expect(data.schema.function.parameters).toBeTruthy();
    expect(disclosed.has("install_env")).toBe(true);
    // 展开后该工具进入下发列表
    expect(toolSchemasForModel({ disclosed }).map((s) => s.function.name)).toContain("install_env");
  });

  it("未知工具返回 TOOL_NOT_FOUND + 修复建议", async () => {
    const r = await executeTool({ name: "load_tool", args: { name: "no_such_tool" } }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("TOOL_NOT_FOUND");
    expect(r.error?.context?.suggestion).toContain("工具摘要");
  });

  it("未注入 disclosedTools 时不报错（只是无法记住展开）", async () => {
    const r = await executeTool({ name: "load_tool", args: { name: "check_env" } }, {});
    expect(r.ok).toBe(true);
  });

  it("缺参数返回 BAD_ARGS", async () => {
    const r = await executeTool({ name: "load_tool", args: {} }, {});
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });
});
