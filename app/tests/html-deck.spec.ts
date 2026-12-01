// @vitest-environment jsdom
// HTML 演示契约：模型回复里抠完整 HTML / 去围栏 / 超大 data URI 安全化 /
// 模型不可用时内置模板兜底（单文件、可交互、无外链）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const chatWithTools = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    chatWithTools: (...a: unknown[]) => chatWithTools(...a),
    writeTextFile: vi.fn(),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { useHtmlDeckStore, extractHtml, sanitizeDeckHtml } from "../src/stores/htmlDeck";

beforeEach(() => {
  setActivePinia(createPinia());
  chatWithTools.mockReset();
  localStorage.clear();
});

describe("HTML 演示 · HTML 抠取", () => {
  it("去掉 Markdown 围栏与前后解释，只留完整 HTML", () => {
    const raw = "好的，以下是演示：\n```html\n<!DOCTYPE html><html><body>hi</body></html>\n```\n希望喜欢";
    const html = extractHtml(raw);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html.endsWith("</html>")).toBe(true);
    expect(html).not.toContain("```");
  });

  it("没有 <html> 结构时返回空串（交给兜底）", () => {
    expect(extractHtml("抱歉我不确定")).toBe("");
  });

  it("超大 base64 资源被截断安全化，避免 iframe 卡死", () => {
    const big = `data:image/png;base64,${"A".repeat(25000)}`;
    const out = sanitizeDeckHtml(`<html><img src="${big}"></html>`);
    expect(out.length).toBeLessThan(30000);
    expect(out).toContain("data:image/svg+xml");
  });
});

describe("HTML 演示 · 生成与兜底", () => {
  it("模型返回 HTML → 直接采用（不走兜底）", async () => {
    chatWithTools.mockResolvedValue({
      ok: true,
      content: "```html\n<!DOCTYPE html><html><body>AI DECK</body></html>\n```",
      note: "",
    });
    const st = useHtmlDeckStore();
    await st.generate("多端协同发布", "cyber", 6);
    expect(st.generating).toBe(false);
    expect(st.fallbackUsed).toBe(false);
    expect(st.html).toContain("AI DECK");
    expect(st.progress).toBe(100);
    expect(st.history[0]?.topic).toBe("多端协同发布");
  });

  it("模型失败 → 内置模板兜底，仍产出可交互单文件 HTML", async () => {
    chatWithTools.mockRejectedValue(new Error("gateway offline"));
    const st = useHtmlDeckStore();
    await st.generate("年度复盘", "cinema", 6);
    expect(st.generating).toBe(false);
    expect(st.fallbackUsed).toBe(true);
    expect(st.error).toContain("兜底");
    expect(st.html).toContain("<!DOCTYPE html>");
    expect(st.html).toContain('type="range"'); // 交互页
    expect(st.html).toContain("年度复盘");
    expect(st.html).not.toMatch(/https?:\/\//i); // 无外链资源
  });

  it("空主题拒绝生成并给出提示", async () => {
    const st = useHtmlDeckStore();
    await st.generate("   ");
    expect(st.generating).toBe(false);
    expect(st.html).toBe("");
    expect(st.error).toContain("主题");
    expect(chatWithTools).not.toHaveBeenCalled();
  });
});

describe("HTML 产物 · 实时看板与指令调度", () => {
  it("实时看板：确定性模板，含实时数据槽与平台消息桥", async () => {
    const st = useHtmlDeckStore();
    await st.generate("产线监控", "cyber", 8, "dashboard");
    expect(st.generating).toBe(false);
    expect(st.fallbackUsed).toBe(false);
    expect(st.kind).toBe("dashboard");
    expect(st.needsLiveData).toBe(true);
    expect(st.html).toContain("实时数据看板");
    expect(st.html).toContain('id="ends"');
    expect(st.html).toContain('id="events"');
    expect(st.html).toContain("WTE.update");
    expect(st.html).toContain("parent.postMessage");
    expect(st.html).toContain("type:'ready'");
    // 实时形态不消耗模型
    expect(chatWithTools).not.toHaveBeenCalled();
    expect(st.history[0]?.kind).toBe("dashboard");
  });

  it("指令调度台：含下发输入、模式选择与动作按钮，指令经消息桥上行", async () => {
    const st = useHtmlDeckStore();
    await st.generate("多端调度", "cockpit", 8, "console");
    expect(st.kind).toBe("console");
    expect(st.needsLiveData).toBe(true);
    expect(st.html).toContain("指令调度台");
    expect(st.html).toContain('id="cmd"');
    expect(st.html).toContain('<option value="ends">拆给多端</option>');
    expect(st.html).toContain('id="mode"');
    expect(st.html).toContain("type:'dispatch'");
    expect(st.html).toContain('data-act="collab"');
    expect(st.html).toContain('data-act="merge"');
    expect(chatWithTools).not.toHaveBeenCalled();
  });

  it("切换形态后重新生成：幻灯片仍走 AI，实时形态不调用模型", async () => {
    chatWithTools.mockResolvedValue({
      ok: true,
      content: "<!DOCTYPE html><html><body>SLIDES</body></html>",
      note: "",
    });
    const st = useHtmlDeckStore();
    await st.generate("主题A", "cyber", 6, "slides");
    expect(chatWithTools).toHaveBeenCalledTimes(1);
    await st.generate("主题B", "cyber", 6, "dashboard");
    expect(chatWithTools).toHaveBeenCalledTimes(1); // 未新增调用
    expect(st.html).toContain("实时数据看板");
  });
});
