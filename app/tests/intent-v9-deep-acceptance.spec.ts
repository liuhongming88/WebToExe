// V9.0 深度验收探针：长尾语义、验收反推与机械核对。
// 与 intent-v9-acceptance.spec.ts 分开：这里允许用 it.fails 固化新发现缺口，不代表已经达标。
import { describe, expect, it } from "vitest";
import {
  decideIntent,
  detectRequirementLanguage,
  detectTechIntent,
  shouldClarifyIntent,
  type IntentCtx,
} from "../src/stores/requirement";
import { buildIntentContract, mechanicalCheck } from "../src/utils/intentContract";
import { buildAcceptance, checkAcceptance } from "../src/stores/acceptance";

const ctx = (): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
});

const cases = [
  { name: "双重否定网页", text: "不是不要网页，而是要做离线页面", lang: "html", ui: "web" },
  { name: "否定原生切换 Python", text: "别做网站，用 Python 写命令行工具批量改名", lang: "python", ui: "" },
  { name: "英文否定 exe", text: "Build a desktop exe, not a website", lang: "cpp", ui: "gui" },
  { name: "英文大屏", text: "Create a sales dashboard as a web page", lang: "html", ui: "dashboard" },
  { name: "英文 Python CLI", text: "Write a Python CLI tool that renames photos", lang: "python", ui: "" },
  { name: "C++ 否定换 Python", text: "不要用 C++，改用 Python 写个脚本", lang: "python", ui: "" },
  { name: "英文 C++ 否定换 Python", text: "Don't use C++; use Python instead for a CLI script", lang: "python", ui: "" },
  { name: "否定后改回 H5", text: "不要网页这句话我说反了，就要 H5", lang: "html", ui: "web" },
  { name: "中文否定 exe", text: "不是网页不好，而是这次必须交付 exe", lang: "cpp", ui: "gui" },
] as const;

describe("I-L5 长尾语义最终决策", () => {
  // 2026-11-24 全部转正：否定消解层（双重否定 / 说反了 / 改用 / don't use）已落地，
  // 这 9 条长尾句式从「预期失败」升级为「必须通过」，回归时直接变红。
  for (const c of cases) {
    it(`${c.name} → ${c.lang}/${c.ui}`, () => {
      const d = decideIntent(c.text, ctx());
      expect({ language: d.language, uiType: d.ui_type }).toEqual({ language: c.lang, uiType: c.ui });
      expect(shouldClarifyIntent(d)).toBe(false);
    });
  }
});

describe("I-L5 语言嗅探与技术栈路由的否定归一", () => {
  it("所有入口都识别中英文否定换语言、自我纠正与普通正例", () => {
    for (const text of ["不要用 C++，改用 Python 写个脚本", "Don't use C++; use Python instead for a CLI script"]) {
      expect(detectRequirementLanguage(text)).toBe("python");
      expect(detectTechIntent(text).intent).toBeNull();
    }
    expect(detectRequirementLanguage("不要网页这句话我说反了，就要 H5")).toBe("html");
    expect(detectTechIntent("不要网页这句话我说反了，就要 H5").intent).toBe("h5");
    expect(detectRequirementLanguage("用 C++ 写桌面程序")).toBe("cpp");
    expect(detectTechIntent("用 C++ 写桌面程序").intent).toBe("cpp");
    expect(detectRequirementLanguage("用 Python 写 CLI")).toBe("python");
    expect(detectTechIntent("用 Python 写 CLI").intent).toBeNull();
  });
});

describe("I-L6 验收反推与逐条核对", () => {
  it("按月统计、导出 CSV、离线使用都应反推为具体验收项", () => {
    const requirement = "做一个网页版记账工具，必须支持按月统计、导出 CSV，还要能离线使用";
    const contract = buildIntentContract(requirement, { language: "html", uiType: "web" });
    const acceptance = buildAcceptance(requirement, { language: "html" });
    const generated = [
      ...contract.hardRequirements,
      ...contract.acceptanceChecks.map((c) => c.desc),
      ...acceptance.map((i) => i.label),
    ].join("\n");
    expect(generated).toContain("按月统计");
    expect(generated).toContain("导出 CSV");
    expect(generated).toContain("离线");
  });

  it("只实现深色切换、漏掉数据导出时不得验收通过", () => {
    const contract = buildIntentContract("做一个网页，必须包含「深色切换」和「数据导出」", {
      language: "html",
      uiType: "web",
    });
    const result = mechanicalCheck(contract, {
      files: [{ path: "index.html", size: 100, content: "<html><body>深色切换</body></html>" }],
      compiled: true,
      runOk: true,
    });
    expect(result.ok).toBe(false);
    expect(result.failures.map((f) => f.desc).join("\n")).toContain("数据导出");
  });

  it("只有 let score = 0 不得算已展示并随操作变化的计分功能", () => {
    const items = buildAcceptance("做一个网页打地鼠，要能计分", { language: "html" });
    const report = checkAcceptance(items, {
      code: "<script>let score = 0;</script>",
      language: "html",
      buildOk: true,
      probeOk: true,
    });
    expect(report.results.find((r) => r.item.check === "score")?.status).not.toBe("passed");
    expect(report.ok).toBe(false);
  });

  it("计分必须同时具有更新证据和用户可见展示证据", () => {
    const items = buildAcceptance("做一个网页打地鼠，要能计分", { language: "html" });
    const scoreResult = (report: ReturnType<typeof checkAcceptance>) =>
      report.results.find((r) => r.item.check === "score")?.status;
    const updateOnly = checkAcceptance(items, {
      code: "<script>let score = 0; function hit(){ score++; }</script>",
      language: "html",
      buildOk: true,
      probeOk: true,
    });
    expect(scoreResult(updateOnly)).toBe("failed");
    expect(updateOnly.ok).toBe(false);

    const staticOnly = checkAcceptance(items, {
      code: "<html><body><span>得分：0</span></body></html>",
      language: "html",
      buildOk: true,
      probeOk: true,
    });
    expect(scoreResult(staticOnly)).toBe("failed");

    const visibleAndUpdating = checkAcceptance(items, {
      code: "<html><body><span id=\"score\">0</span><script>let score = 0; function hit(){ score++; document.querySelector(\"#score\").textContent = `得分：${score}`; }</script></body></html>",
      language: "html",
      buildOk: true,
      probeOk: true,
    });
    expect(scoreResult(visibleAndUpdating)).toBe("passed");
  });
});
