import { describe, it, expect } from "vitest";
import {
  parseColor,
  relativeLuminance,
  contrastRatio,
  auditDesignCode,
  auditSummary,
  auditPasses,
  designGate,
} from "../src/utils/designAudit";
import { APPLE_HIG_TOKEN_BLOCK, isAppleHigRequest } from "../src/stores/designTokens";
import { designIntelligenceBlock } from "../src/utils/designIntelligence";

describe("颜色解析与 WCAG 对比度", () => {
  it("解析 #rgb / #rrggbb / rgb() / rgba() / 命名色", () => {
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("#0088FF")).toEqual({ r: 0, g: 136, b: 255, a: 1 });
    expect(parseColor("rgb(0, 136, 255)")).toEqual({ r: 0, g: 136, b: 255, a: 1 });
    expect(parseColor("rgba(60,60,67,.6)")?.a).toBeCloseTo(0.6);
    expect(parseColor("white")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("transparent")).toBeNull();
    expect(parseColor("not-a-color")).toBeNull();
  });

  it("黑底白字对比度为 21:1，同色为 1:1", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBe(21);
    expect(contrastRatio("#123456", "#123456")).toBe(1);
  });

  it("Apple 旧蓝 #007AFF 在白底不足 4.5:1（这正是 WB014 要抓的）", () => {
    const ratio = contrastRatio("#007AFF", "#FFFFFF");
    expect(ratio).not.toBeNull();
    expect(ratio!).toBeLessThan(4.5);
    expect(ratio!).toBeGreaterThan(3);
  });

  it("无法解析的颜色返回 null，不编造数值", () => {
    expect(contrastRatio("var(--x)", "#fff")).toBeNull();
  });

  it("相对亮度：白 1，黑 0", () => {
    expect(relativeLuminance({ r: 255, g: 255, b: 255, a: 1 })).toBeCloseTo(1, 5);
    expect(relativeLuminance({ r: 0, g: 0, b: 0, a: 1 })).toBeCloseTo(0, 5);
  });
});

describe("HIG 静态审查（WB 规则）", () => {
  it("WB001 字号过小", () => {
    const f = auditDesignCode("button { font-size: 9px; }");
    expect(f.some((x) => x.rule === "WB001" && x.severity === "high")).toBe(true);
  });

  it("WB002 禁止缩放", () => {
    const f = auditDesignCode('<meta name="viewport" content="width=device-width,user-scalable=no">');
    expect(f.some((x) => x.rule === "WB002")).toBe(true);
  });

  it("WB003 outline:none 且无 :focus-visible", () => {
    const f = auditDesignCode("a { outline: none; }");
    expect(f.some((x) => x.rule === "WB003")).toBe(true);
  });

  it("WB003 有 :focus-visible 时不报", () => {
    const f = auditDesignCode("a { outline: none; } a:focus-visible { outline: 3px solid #0088FF; }");
    expect(f.some((x) => x.rule === "WB003")).toBe(false);
  });

  it("WB006 有动效但无 prefers-reduced-motion", () => {
    const f = auditDesignCode(".card { transition: transform 200ms ease; }");
    expect(f.some((x) => x.rule === "WB006")).toBe(true);
  });

  it("WB007 没有深色模式支持", () => {
    const f = auditDesignCode(".card { color: #111; background: #fff; }");
    expect(f.some((x) => x.rule === "WB007")).toBe(true);
  });

  it("WB007 用 light-dark() 时不报", () => {
    const f = auditDesignCode(":root { color-scheme: light dark; } .c { color: light-dark(#000,#fff); }");
    expect(f.some((x) => x.rule === "WB007")).toBe(false);
  });

  it("WB008 旧版 Apple 色值", () => {
    const f = auditDesignCode(".btn { background: #007AFF; }");
    expect(f.some((x) => x.rule === "WB008")).toBe(true);
  });

  it("WB009 按钮高度小于 44px", () => {
    const f = auditDesignCode(".btn { height: 30px; }");
    expect(f.some((x) => x.rule === "WB009")).toBe(true);
  });

  it("WB009 高度 44px 不报", () => {
    const f = auditDesignCode(".btn { min-height: 44px; }");
    expect(f.some((x) => x.rule === "WB009")).toBe(false);
  });

  it("WB010 内嵌 SF 字体", () => {
    const f = auditDesignCode('@font-face { font-family: SF; src: url("SF-Pro.ttf"); }');
    expect(f.some((x) => x.rule === "WB010" && x.severity === "high")).toBe(true);
  });

  it("WB011 Apple 商标字符", () => {
    const f = auditDesignCode(`<span>\uF8FF</span>`);
    expect(f.some((x) => x.rule === "WB011")).toBe(true);
  });

  it("WB012 viewport-fit=cover 无安全区", () => {
    const f = auditDesignCode('<meta name="viewport" content="width=device-width,viewport-fit=cover">');
    expect(f.some((x) => x.rule === "WB012")).toBe(true);
  });

  it("WB014 对比度不足（浅灰底灰字）", () => {
    const f = auditDesignCode(".muted { color: #999999; background: #ffffff; }");
    const hit = f.find((x) => x.rule === "WB014");
    expect(hit).toBeTruthy();
    expect(hit!.severity).toBe("high");
    expect(hit!.message).toContain(":1");
  });

  it("WB014 高对比不报", () => {
    const f = auditDesignCode(".body { color: #000000; background: #ffffff; }");
    expect(f.some((x) => x.rule === "WB014")).toBe(false);
  });

  it("WB004/WB005 毛玻璃缺前缀与降级", () => {
    const f = auditDesignCode(".glass { backdrop-filter: blur(24px); }");
    expect(f.some((x) => x.rule === "WB004")).toBe(true);
    expect(f.some((x) => x.rule === "WB005")).toBe(true);
  });

  it("非 UI 代码直接返回空，避免误报", () => {
    expect(auditDesignCode("const x = 1; // 纯逻辑")).toEqual([]);
    expect(auditDesignCode("")).toEqual([]);
  });

  it("合规页面无高危项", () => {
    const html = `<!DOCTYPE html><html><head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>
        :root { color-scheme: light dark; --tint: #0088FF; }
        body { font-family: -apple-system, "PingFang SC", sans-serif; font-size: 17px;
               color: light-dark(#000, #fff); background: light-dark(#fff, #000); }
        .btn { min-height: 44px; border-radius: 999px; background: #0A6FE0; color: #fff;
               transition: transform 200ms cubic-bezier(.22,1,.36,1); }
        .btn:focus-visible { outline: 3px solid #0088FF; }
        @media (prefers-reduced-motion: reduce) { .btn { transition-duration: 1ms; } }
      </style></head><body><button class="btn">开始</button></body></html>`;
    const f = auditDesignCode(html);
    expect(auditPasses(f)).toBe(true);
    expect(f.filter((x) => x.severity === "high")).toHaveLength(0);
  });
});

describe("接入产物验收：probeHtml 的 HIG advisory", () => {
  const badHtml = `<!DOCTYPE html><html><body>
    <button style="height:20px;font-size:9px">小按钮</button>
    <style>.t{color:#999;background:#fff}</style>
  </body></html>`;

  const goodHtml = `<!DOCTYPE html><html><head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      :root{color-scheme:light dark}
      body{font-family:-apple-system,"PingFang SC",sans-serif;font-size:17px;
           color:light-dark(#000,#fff);background:light-dark(#fff,#000)}
      .btn{min-height:44px;border-radius:999px;background:#0A6FE0;color:#fff}
    </style></head><body><button class="btn">好按钮</button></body></html>`;

  it("默认（advisory）：设计问题记录在 design 字段，但不阻断 ok", async () => {
    const { probeHtml } = await import("../src/stores/verify");
    const r = probeHtml(badHtml);
    expect(r.design).toBeTruthy();
    expect(r.design!.passes).toBe(false);
    expect(r.design!.findings.length).toBeGreaterThan(0);
    // 结构没问题 → ok 仍为 true，不因设计问题阻断功能交付
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("HIG");
  });

  it("严格模式：高危设计问题阻断 ok", async () => {
    const { probeHtml } = await import("../src/stores/verify");
    const r = probeHtml(badHtml, { strictDesign: true });
    expect(r.ok).toBe(false);
    expect(r.design!.passes).toBe(false);
  });

  it("合规页面两种模式都通过", async () => {
    const { probeHtml } = await import("../src/stores/verify");
    expect(probeHtml(goodHtml).ok).toBe(true);
    expect(probeHtml(goodHtml, { strictDesign: true }).ok).toBe(true);
    expect(probeHtml(goodHtml).design!.passes).toBe(true);
  });
});

describe("审查汇总", () => {
  it("按严重级别计数", () => {
    const findings = [
      { rule: "WB001", severity: "high" as const, message: "", hint: "" },
      { rule: "WB008", severity: "low" as const, message: "", hint: "" },
    ];
    expect(auditSummary(findings)).toContain("2 项");
    expect(auditSummary(findings)).toContain("高 1");
    expect(auditPasses(findings)).toBe(false);
  });

  it("空结果视为通过", () => {
    expect(auditPasses([])).toBe(true);
    expect(auditSummary([])).toContain("通过");
  });
});

describe("Apple 令牌块与设计智能层接入", () => {
  it("需求点名 Apple 风格时判据命中", () => {
    expect(isAppleHigRequest("做一个苹果风的设置页")).toBe(true);
    expect(isAppleHigRequest("要 iOS 感")).toBe(true);
    expect(isAppleHigRequest("按 HIG 规范做")).toBe(true);
    expect(isAppleHigRequest("做个管理系统")).toBe(false);
    expect(isAppleHigRequest("")).toBe(false);
  });

  it("Apple 令牌块含真实系统色与尺寸，不含旧色值", () => {
    expect(APPLE_HIG_TOKEN_BLOCK).toContain("#0088FF");
    expect(APPLE_HIG_TOKEN_BLOCK).toContain("44×44px");
    expect(APPLE_HIG_TOKEN_BLOCK).toContain("42rem");
    expect(APPLE_HIG_TOKEN_BLOCK).not.toContain("#007AFF");
  });

  it("设计智能块包含 Apple HIG 第七块（对三个调用方自动生效）", () => {
    const block = designIntelligenceBlock({ language: "html" });
    expect(block).toContain("七、Apple Design");
    expect(block).toContain("light-dark(");
    expect(block).toContain("prefers-reduced-motion");
    // 原有六块仍在，未被破坏
    expect(block).toContain("一、Taste Skill");
    expect(block).toContain("二、UI UX Pro Max");
    expect(block).toContain("六、Impeccable");
  });
});

describe("落盘设计门禁（自动调用，无需用户点名）", () => {
  const BAD_PAGE = `<html><head><style>
    body { background: #FFFFFF; color: #999999; font-size: 10px; }
    .btn { height: 20px; background: #0088FF; color: #FFFFFF; }
  </style></head><body><button class="btn">保存</button></body></html>`;

  const GOOD_PAGE = `<html><head><style>
    :root { color-scheme: light dark; }
    body { background: #FFFFFF; color: #1D1D1F; font-size: 17px; }
    .btn { min-height: 44px; background: #0A6FE0; color: #FFFFFF; border-radius: 999px; }
    button:focus-visible { outline: 3px solid #0088FF; }
  </style></head><body><button class="btn">保存</button></body></html>`;

  it("劣质页面被判阻断，且清单可直接照做", () => {
    const gate = designGate(BAD_PAGE);
    expect(gate.ok).toBe(false);
    expect(gate.blocking.length).toBeGreaterThan(0);
    expect(gate.blocking.map((f) => f.rule)).toContain("WB014");
    expect(gate.message).toContain("HIG");
    expect(gate.message).toContain("改法");
  });

  it("达标页面通过，不产生阻断项", () => {
    const gate = designGate(GOOD_PAGE);
    expect(gate.ok).toBe(true);
    expect(gate.blocking).toHaveLength(0);
    expect(gate.message).toBe("");
  });

  it("中低危只进 advisories，不阻断交付", () => {
    const gate = designGate(`<html><style>.card { border-radius: 14px; }</style></html>`);
    expect(gate.ok).toBe(true);
    expect(gate.advisories.some((f) => f.rule === "WB015")).toBe(true);
  });

  it("非网页内容不误伤", () => {
    expect(designGate("int main() { return 0; }").ok).toBe(true);
    expect(designGate("").findings).toHaveLength(0);
  });
});
