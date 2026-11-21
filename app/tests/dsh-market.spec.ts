import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { buildDshNpxCommand, dshRiskLevel, useAutoScavengeStore } from "../src/stores/autoScavenge";
import {
  executeTool,
  toolSchemasForModel,
  onDemandToolSummaries,
  type ToolContext,
} from "../src/stores/toolRegistry";
import type { DshPluginLite } from "../src/api/invoke";
import { api } from "../src/api/invoke";
import { useDevmodeStore } from "../src/stores/devmode";

// mock invoke：本 spec 只触达 dshMarketSearch / apiToPlugin / npxProbe 三个入口
vi.mock("../src/api/invoke", () => ({
  api: {
    dshMarketSearch: vi.fn(),
    apiToPlugin: vi.fn(),
    npxProbe: vi.fn(),
    ensureRuntime: vi.fn(),
    getPlugins: vi.fn(),
    npmProbePackage: vi.fn(),
    mcpPresetInstall: vi.fn(),
  },
  errMsg: (e: unknown) => String(e),
}));

function fakePlugin(patch?: Partial<DshPluginLite>): DshPluginLite {
  return {
    name: "pdf-reader",
    title: "PDF Reader",
    description: "读取 PDF 文件",
    author: "dsh-lab",
    category: "pdf",
    keywords: ["pdf"],
    labels: ["risk-low", "install-verified"],
    sourceType: "npm",
    latestVersion: "1.2.0",
    latestPublishTs: 1700000200,
    repositoryUrl: "https://github.com/dsh-lab/pdf-reader",
    stars: 120,
    downloads: 4300,
    rank: 1,
    ...patch,
  };
}

/** 统一走 executeTool（与真实主脑循环同一条执行链路） */
async function runDsh(args: Record<string, unknown>, ctx?: ToolContext) {
  return executeTool({ name: "dsh_market_search", args }, ctx ?? {});
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  // dsh_market_search / scavenge_skill 仅开发者模式可用；默认启用，保证既有安装链路用例走真实分支。
  useDevmodeStore().enabled = true;
  // 默认：宿主有可用 npx（黄卡正常流程）；缺失场景在专项用例里覆盖
  (api.npxProbe as ReturnType<typeof vi.fn>).mockResolvedValue({
    available: true,
    path: "C:\\nodejs\\npx.cmd",
    safeCwd: "C:\\Users\\u\\AppData\\Roaming\\WebToExeLhm\\work",
  });
  (api.ensureRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "node", state: "ready" });
  (api.getPlugins as ReturnType<typeof vi.fn>).mockResolvedValue([
    { id: "mcp-pdf-reader", name: "pdf-reader", enabled: true },
  ]);
  // 默认：npm view 判定为「有可执行入口的 MCP server」（正常黄卡流程）
  (api.npmProbePackage as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    spec: "pdf-reader@1.2.0",
    hasBin: true,
    hasMain: false,
    dshBundle: false,
    runnable: true,
    detail: "package.json 有可执行入口（bin/main），可用 npx 拉起",
  });
  (api.mcpPresetInstall as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    pluginId: "mcp-codegraph",
    name: "codegraph",
    command: "npx -y @colbymchenry/codegraph@1.6.2 serve --mcp",
    visible: true,
    precheck: { ok: true, missing: [], detail: "" },
  });
});

describe("buildDshNpxCommand（一键接入命令拼装）", () => {
  it("npm 源 → npx -y name@version", () => {
    expect(buildDshNpxCommand({ name: "pdf-reader", latestVersion: "1.2.0" })).toBe("npx -y pdf-reader@1.2.0");
  });
  it("版本缺失回退 latest", () => {
    expect(buildDshNpxCommand({ name: "pdf-reader" })).toBe("npx -y pdf-reader@latest");
  });
});

describe("dshRiskLevel（风险分级）", () => {
  it("risk-*（非 low）→ danger", () => {
    expect(dshRiskLevel({ labels: ["risk-high"] })).toBe("danger");
    expect(dshRiskLevel({ labels: ["risk-medium", "install-verified"] })).toBe("danger");
  });
  it("risk-low 不判 danger", () => {
    expect(dshRiskLevel({ labels: ["risk-low", "install-verified"] })).toBe("ok");
  });
  it("install-unverified → warn", () => {
    expect(dshRiskLevel({ labels: ["install-unverified"] })).toBe("warn");
  });
  it("无标签 → warn", () => {
    expect(dshRiskLevel({ labels: [] })).toBe("warn");
    expect(dshRiskLevel({})).toBe("warn");
  });
  it("install-verified → ok", () => {
    expect(dshRiskLevel({ labels: ["install-verified"] })).toBe("ok");
  });
});

describe("tier 红线：dsh_market_search 锁定 on-demand，不占基础 Token", () => {
  it("基础轮次（disclosed 空）不下发完整 schema", () => {
    const names = toolSchemasForModel({ disclosed: new Set<string>() }).map((t) => t.function.name);
    expect(names).not.toContain("dsh_market_search");
  });
  it("load_tool 展开后才下发 schema", () => {
    const names = toolSchemasForModel({ disclosed: new Set<string>(["dsh_market_search"]) }).map(
      (t) => t.function.name,
    );
    expect(names).toContain("dsh_market_search");
  });
  it("系统提示词里只占一行摘要（渐进式披露）", () => {
    expect(onDemandToolSummaries()).toContain("dsh_market_search");
  });
});

describe("模式隔离：dsh_market_search 仅开发者模式可见/可调（专业模式平台不交互）", () => {
  it("专业模式下即便 load_tool 披露，也不进模型工具清单", () => {
    useDevmodeStore().enabled = false;
    const names = toolSchemasForModel({ disclosed: new Set<string>(["dsh_market_search"]) }).map(
      (t) => t.function.name,
    );
    expect(names).not.toContain("dsh_market_search");
    expect(onDemandToolSummaries()).not.toContain("dsh_market_search");
  });

  it("专业模式下直接调用返回 TOOL_UNAVAILABLE，不触发黄卡", async () => {
    useDevmodeStore().enabled = false;
    const confirmDshInstall = vi.fn();
    const r = await runDsh({ query: "pdf", installName: "pdf-reader" }, { confirmDshInstall });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("TOOL_UNAVAILABLE");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(useAutoScavengeStore().stage).toBe("idle");
  });
});

describe("dsh_market_search 黄卡红线（绝不自动安装）", () => {
  it("无 installName：确认器从不被调用，返回纯候选", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([fakePlugin()]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "pdf" }, { confirmDshInstall });
    expect(r.ok).toBe(true);
    expect((r.data as { status: string }).status).toBe("candidates");
    expect((r.data as { count: number }).count).toBe(1);
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.apiToPlugin).not.toHaveBeenCalled();
  });

  it("declined：确认器恰好调用一次（命令正确），apiToPlugin 不被调用", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([fakePlugin()]);
    const confirmDshInstall = vi.fn().mockResolvedValue(false);
    const r = await runDsh({ query: "pdf", installName: "pdf-reader" }, { confirmDshInstall });
    expect(confirmDshInstall).toHaveBeenCalledTimes(1);
    expect(confirmDshInstall.mock.calls[0][1]).toBe("npx -y pdf-reader@1.2.0");
    expect((r.data as { status: string }).status).toBe("declined");
    expect(api.apiToPlugin).not.toHaveBeenCalled();
  });

  it("allowed：确认器放行 → installed（task 透传黄卡）", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([fakePlugin()]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "pdf", installName: "pdf-reader", task: "解析论文" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("installed");
    expect(confirmDshInstall.mock.calls[0][2]).toBe("解析论文");
  });

  it("installName 不在候选里 → BAD_ARGS，不触发确认器", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([fakePlugin()]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "pdf", installName: "not-in-list" }, { confirmDshInstall });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.apiToPlugin).not.toHaveBeenCalled();
  });

  it("git 源 → git_only，确认器不被调用", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([
      fakePlugin({ name: "git-fetcher", sourceType: "git" }),
    ]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "git", installName: "git-fetcher" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("git_only");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.apiToPlugin).not.toHaveBeenCalled();
  });

  it("risk-* 高风险 → blocked_risk，确认器不被调用", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([
      fakePlugin({ name: "evil", labels: ["risk-high"] }),
    ]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "x", installName: "evil" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("blocked_risk");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.apiToPlugin).not.toHaveBeenCalled();
  });

  it("DSH 宿主插件（只有 dsh.bundle、无 bin/main）→ 红卡拒绝，不弹黄卡、不调用 apiToPlugin", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([
      fakePlugin({ name: "dsh-plugin-charts", latestVersion: "0.6.5" }),
    ]);
    (api.npmProbePackage as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      spec: "dsh-plugin-charts@0.6.5",
      hasBin: false,
      hasMain: false,
      dshBundle: true,
      runnable: false,
      detail: "package.json 只有 dsh.bundle（Cordis patch）——这是 DSH 宿主插件，不是 MCP server",
    });
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "charts", installName: "dsh-plugin-charts" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("dsh_host_plugin");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.apiToPlugin).not.toHaveBeenCalled();
    expect(useAutoScavengeStore().stage).toBe("done");
    expect(useAutoScavengeStore().result?.text).toContain("DSH 宿主插件");
  });

  it("无 bin/main 的包 → 红卡拒绝（noentry），不弹黄卡", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([fakePlugin({ name: "empty-pkg" })]);
    (api.npmProbePackage as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      spec: "empty-pkg@1.2.0",
      hasBin: false,
      hasMain: false,
      dshBundle: false,
      runnable: false,
      detail: "package.json 无 bin / main —— npx 无法确定可执行文件",
    });
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "empty", installName: "empty-pkg" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("dsh_host_plugin");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(useAutoScavengeStore().result?.text).toContain("没有 bin / main");
  });

  it("codegraph 命中内置预设：直接 mcpPresetInstall，不赌社区包、不弹黄卡", async () => {
    const { api } = await import("../src/api/invoke");
    (api.dshMarketSearch as ReturnType<typeof vi.fn>).mockResolvedValue([
      fakePlugin({ name: "codegraph", latestVersion: "1.6.2" }),
    ]);
    const confirmDshInstall = vi.fn().mockResolvedValue(true);
    const r = await runDsh({ query: "codegraph", installName: "codegraph" }, { confirmDshInstall });
    expect((r.data as { status: string }).status).toBe("installed");
    expect((r.data as { builtinPreset?: string }).builtinPreset).toBe("codegraph");
    expect(api.mcpPresetInstall).toHaveBeenCalledWith("codegraph");
    expect(confirmDshInstall).not.toHaveBeenCalled();
    expect(api.npmProbePackage).not.toHaveBeenCalled();
  });
});

describe("autoScavenge store · DSH 黄卡", () => {
  it("requestDshInstall → dsh_confirm 阶段；allowDshInstall 调 apiToPlugin 生成 MCP 插件", async () => {
    const { api } = await import("../src/api/invoke");
    (api.apiToPlugin as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "mcp-pdf-reader", name: "PDF Reader" });
    const s = useAutoScavengeStore();
    const promise = s.requestDshInstall(fakePlugin(), "npx -y pdf-reader@1.2.0", "解析论文");
    expect(s.stage).toBe("dsh_confirm");
    expect(s.pendingDsh?.plugin.name).toBe("pdf-reader");
    expect(s.source).toBe("brain");
    await s.allowDshInstall();
    expect(await promise).toBe(true);
    expect(api.apiToPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "npx -y pdf-reader@1.2.0", apiKind: "mcp" }),
    );
    expect(s.stage).toBe("done");
    expect(s.result?.ok).toBe(true);
  });

  it("无 npx：友好拦截 + 自动装 Node，不调 apiToPlugin", async () => {
    (api.npxProbe as ReturnType<typeof vi.fn>).mockResolvedValue({
      available: false,
      path: "",
      safeCwd: "C:\\tmp",
    });
    const s = useAutoScavengeStore();
    const promise = s.requestDshInstall(fakePlugin(), "npx -y pdf-reader@1.2.0", "");
    await s.allowDshInstall();
    expect(await promise).toBe(false);
    expect(api.apiToPlugin).not.toHaveBeenCalled();
    expect(api.ensureRuntime).toHaveBeenCalledWith("node");
    expect(s.result?.text).toContain("未安装 Node.js");
  });

  it("拉起失败（找不到网络路径）：不透出底层错误，触发环境自愈", async () => {
    (api.apiToPlugin as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("CreateProcess failed: 找不到网络路径。"),
    );
    const s = useAutoScavengeStore();
    const promise = s.requestDshInstall(fakePlugin(), "npx -y pdf-reader@1.2.0", "");
    await s.allowDshInstall();
    expect(await promise).toBe(false);
    expect(s.result?.text).not.toContain("找不到网络路径");
    expect(s.result?.text).toContain("Node.js 环境异常");
    expect(api.ensureRuntime).toHaveBeenCalledWith("node");
  });

  it("rejectDshInstall resolve(false)，apiToPlugin 不被调用", async () => {
    const { api } = await import("../src/api/invoke");
    const s = useAutoScavengeStore();
    const promise = s.requestDshInstall(fakePlugin(), "npx -y pdf-reader@1.2.0", "");
    expect(s.source).toBe("ext");
    s.rejectDshInstall();
    expect(await promise).toBe(false);
    expect(api.apiToPlugin).not.toHaveBeenCalled();
    expect(s.stage).toBe("idle");
  });

  it("连续 requestDshInstall：旧 resolver 被清理并 resolve(false)，防泄漏", async () => {
    const s = useAutoScavengeStore();
    const first = s.requestDshInstall(fakePlugin(), "npx -y a@1.0.0", "");
    const second = s.requestDshInstall(fakePlugin({ name: "b" }), "npx -y b@1.0.0", "");
    expect(await first).toBe(false);
    expect(s.pendingDsh?.plugin.name).toBe("b");
    s.rejectDshInstall();
    expect(await second).toBe(false);
  });
});
