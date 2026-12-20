// 意图层固定考卷：模糊需求 → 期望契约（零模型、可复现）。
import { describe, expect, it } from "vitest";
import {
  draftIntentCasesFromFeedback,
  evaluateIntentCase,
  formatConfusionMatrix,
  intentCaseSetHash,
  intentFeedbackCoverage,
  intentReportLine,
  runIntentTaskset,
  validateIntentCaseset,
  INTENT_CASES,
  INTENT_CASESET_VERSION,
  INTENT_LAYERS,
} from "../src/utils/intentTaskset";

describe("意图考卷自检", () => {
  it("冻结考卷本身健康（无重复 id / 空 prompt / 无断言）", () => {
    expect(validateIntentCaseset()).toEqual([]);
  });

  it("指纹稳定：同一份考卷永远同一 hash", () => {
    expect(intentCaseSetHash()).toBe(intentCaseSetHash());
    expect(intentCaseSetHash().startsWith(`${INTENT_CASESET_VERSION}:`)).toBe(true);
  });
});

describe("意图考卷：平台要先听懂，再谈模型水平", () => {
  const report = runIntentTaskset();

  it("所有冻结用例全部通过", () => {
    // 失败时把逐条 miss 打出来，方便定位是哪条意图退化
    expect(report.misses).toEqual([]);
    expect(report.passed).toBe(report.total);
    expect(report.accuracy).toBe(1);
  });

  it("分维准确率全部 100%（语言 / 形态 / 交付物 / 澄清）", () => {
    expect(report.dims.language.accuracy).toBe(1);
    expect(report.dims.ui.accuracy).toBe(1);
    expect(report.dims.deliverable.accuracy).toBe(1);
    expect(report.dims.clarify.accuracy).toBe(1);
    expect(report.contract.accuracy).toBe(1);
  });

  it("摘要行包含全部维度，可直接进日志", () => {
    const line = intentReportLine(report);
    for (const k of ["意图考卷", "语言", "形态", "交付物", "澄清", "契约", "分层"]) {
      expect(line).toContain(k);
    }
  });
});

describe("能力分层与混淆矩阵（P1-2）", () => {
  const report = runIntentTaskset();

  it("五层都有足够样本：任何一层少于 8 条就算考卷退化成「只考显式需求」", () => {
    // 分层是本次扩容的核心：没有 inferred/negation/beyond 的样本，规则退化抓不住。
    for (const layer of INTENT_LAYERS) {
      expect(report.layers[layer].total, `分层 ${layer} 样本不足`).toBeGreaterThanOrEqual(8);
    }
  });

  it("每层都 100%：分层不是给总分化妆，任何一层掉分都要当场红", () => {
    for (const layer of INTENT_LAYERS) {
      const s = report.layers[layer];
      expect(s.accuracy, `分层 ${layer} 未达标：${s.correct}/${s.total}`).toBe(1);
    }
  });

  it("交付形态混淆矩阵对角占满：非对角线 = 把 A 认成 B", () => {
    const { expected, actual, matrix } = report.confusion;
    expect(expected.length).toBeGreaterThan(0);
    const offDiagonal: string[] = [];
    for (const exp of expected) {
      for (const act of actual) {
        if (exp === act) continue;
        const n = matrix[exp]?.[act] ?? 0;
        if (n > 0) offDiagonal.push(`${exp}→${act}：${n} 条`);
      }
    }
    expect(offDiagonal).toEqual([]);
  });

  it("混淆矩阵覆盖全部形态：console / dashboard / gui / mobile / web 都得考到", () => {
    // 只考 web 的考卷，等于没考形态判定。
    for (const ui of ["console", "dashboard", "gui", "mobile", "web"]) {
      expect(report.confusion.expected, `混淆矩阵缺形态 ${ui}`).toContain(ui);
    }
  });

  it("矩阵渲染成等宽文本：行首是期望形态，列首是实际形态", () => {
    const text = formatConfusionMatrix(report);
    const [head] = text.split("\n");
    expect(head).toContain("期望");
    expect(text).toContain("dashboard");
    expect(text.split("\n").length).toBe(report.confusion.expected.length + 1);
  });

  it("失败项带分层标记：定位退化时不用再猜属于哪类能力", () => {
    for (const m of report.misses) {
      expect(INTENT_LAYERS).toContain(m.layer);
    }
  });
});

describe("纠正样本 → 考卷回流", () => {
  const now = Date.now();
  const samples = [
    { text: "做一个打地鼠网页小游戏", wrong: "cpp 控制台", right: "用 HTML 写个网页小游戏", note: "澄清卡改选", ts: now },
    { text: "做一个销售数据大屏看板", wrong: "cpp", right: "用 HTML 写个网页大屏", ts: now },
    { text: "只有原话没有纠正结论", ts: now },
  ];

  it("只产出可断言的候选用例，且绝不自动改写冻结考卷", () => {
    const before = intentCaseSetHash();
    const drafts = draftIntentCasesFromFeedback(samples);
    expect(drafts).toHaveLength(2);
    expect(drafts[0].id.startsWith("fb-")).toBe(true);
    expect(drafts[0].prompt).toBe("做一个打地鼠网页小游戏");
    expect(drafts[0].expect.language).toBe("html");
    expect(drafts[0].expect.uiType).toBe("web");
    expect(drafts[0].expect.clarify).toBe(false);
    // 冻结考卷指纹不变：回流只产草稿，人工复核后才进 INTENT_CASES
    expect(intentCaseSetHash()).toBe(before);
  });

  it("id 稳定：同一条纠正样本重复回流指纹一致（可去重）", () => {
    const pick = (list: ReturnType<typeof draftIntentCasesFromFeedback>) =>
      list.find((c) => c.prompt === "做一个打地鼠网页小游戏")!.id;
    const a = pick(draftIntentCasesFromFeedback(samples));
    const b = pick(draftIntentCasesFromFeedback([...samples].reverse()));
    expect(a).toBe(b);
  });

  it("命中率统计：已内化的纠正样本准确率 100%，无断言样本不计入", () => {
    const cov = intentFeedbackCoverage(samples);
    expect(cov.total).toBe(2);
    expect(cov.passed).toBe(2);
    expect(cov.accuracy).toBe(1);
    expect(cov.misses).toEqual([]);
  });
});

describe("本轮真机缺口回归（2026-12-20）", () => {
  // 这几条都先由 100+ 分层语料抓出来，再补进冻结考卷。写在这里是为了让「修了什么」
  // 与「哪条规则负责」一一对应——只靠考卷大数组的话，退化时看不出是谁的锅。
  const byId = (id: string) => INTENT_CASES.find((c) => c.id === id)!;

  it("HTML5 不再漏判成原生：\\bhtml\\b 匹配不到 HTML5（5 是词字符）", () => {
    const r = evaluateIntentCase(byId("ex-html5-jump"));
    expect(r.pass).toBe(true);
    expect(r.got.language).toBe("html");
    expect(r.got.uiType).toBe("web");
  });

  it("「驾驶舱 / 指挥中心 / 仪表盘」都算大屏，不能只认「大屏/看板」", () => {
    for (const id of ["in-cockpit", "in-command-center", "in-traffic-dashboard"]) {
      const r = evaluateIntentCase(byId(id));
      expect(r.pass, `${id} 未判成大屏`).toBe(true);
      expect(r.got.uiType).toBe("dashboard");
    }
  });

  it("否定消解必须同时作用在形态上：「别给我控制台，我要网页」", () => {
    const r = evaluateIntentCase(byId("neg-no-console"));
    expect(r.pass).toBe(true);
    expect(r.got.language).toBe("html");
    expect(r.got.uiType).toBe("web");
  });

  it("否定大屏后不能因残留「大屏」二字判 dashboard", () => {
    for (const id of ["neg-no-board", "neg-not-board-landing"]) {
      const r = evaluateIntentCase(byId(id));
      expect(r.pass, `${id} 仍被判成大屏`).toBe(true);
      expect(r.got.uiType).toBe("web");
    }
  });

  it("否定消解作用到交付物：「不是要网页，我要 exe」不能判 web", () => {
    const r = evaluateIntentCase(byId("neg-not-web-exe"));
    expect(r.pass).toBe(true);
    expect(r.got.deliverable).toBe("exe");
  });

  it("属性改写不切句：「把首页改成深色主题」仍要保留网页信号", () => {
    // 「改成」在「换语言」时才切前半句；否则会把「首页」这类形态信号一起丢掉。
    const r = evaluateIntentCase(byId("modify-homepage-dark"));
    expect(r.pass).toBe(true);
    expect(r.got.language).toBe("html");
  });
});

describe("单条评测", () => {
  it("点名 C++ 控制台：零澄清 + 契约带编译项", () => {
    const c = INTENT_CASES.find((x) => x.id === "explicit-cpp-console")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.language).toBe("cpp");
    expect(r.got.clarify).toBe(false);
    expect(r.got.contract.acceptanceChecks.map((x) => x.kind)).toContain("compile_ok");
  });

  it("模糊需求：断言的是「应该澄清」，不赌它猜出的语言", () => {
    const c = INTENT_CASES.find((x) => x.id === "ambiguous-snake")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.clarify).toBe(true);
    expect(c.expect.language).toBeUndefined();
  });

  it("澄清答案（网页大屏）：不重复追问，且不强制编译", () => {
    const c = INTENT_CASES.find((x) => x.id === "clarify-answer-web")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.clarify).toBe(false);
    expect(r.got.contract.acceptanceChecks.some((x) => x.kind === "compile_ok")).toBe(false);
  });
});
