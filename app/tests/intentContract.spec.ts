import { describe, expect, it } from "vitest";
import {
  buildIntentContract,
  contractBrief,
  detectDeliverable,
  mechanicalCheck,
  FORBIDDEN_AI_CODE_SINS,
  type ArtifactSnapshot,
} from "../src/utils/intentContract";

const snap = (over: Partial<ArtifactSnapshot> = {}): ArtifactSnapshot => ({
  // 内容需覆盖贪吃蛇契约里的短需求词（方向键可控），否则 has_required_words 会判死
  files: [{ path: "out/main.cpp", size: 1200, content: "// 贪吃蛇 方向键可控\nint main(){return 0;}" }],
  ...over,
});

describe("detectDeliverable", () => {
  it("识别游戏与大屏", () => {
    expect(detectDeliverable("写一个贪吃蛇游戏")).toBe("game");
    expect(detectDeliverable("做一个销售数据大屏看板")).toBe("dashboard");
  });

  it("cpp 无 GUI 判控制台、有 GUI 判 exe", () => {
    expect(detectDeliverable("写个 C++ 程序", "cpp", "")).toBe("console");
    expect(detectDeliverable("写个 C++ 程序", "cpp", "gui")).toBe("exe");
  });

  it("pdf / 插件 / 网页", () => {
    expect(detectDeliverable("导出成 PDF 报告")).toBe("pdf");
    expect(detectDeliverable("装一个 mcp 插件")).toBe("plugin");
    expect(detectDeliverable("做一个落地页")).toBe("web");
  });

  it("大屏 + 残留 cpp 字段仍判大屏，不被语言短路（真机回归）", () => {
    expect(detectDeliverable("做一个销售数据大屏看板", "cpp", "")).toBe("dashboard");
    expect(detectDeliverable("数据大屏看板", "cpp", "gui")).toBe("dashboard");
  });

  it("网页形态 + 残留 cpp 字段仍判 web", () => {
    expect(detectDeliverable("做一个落地页", "cpp", "")).toBe("web");
  });
});

describe("buildIntentContract", () => {
  it("贪吃蛇契约含核心玩法与编译项", () => {
    const c = buildIntentContract("写一个 C++ 控制台贪吃蛇并编译", { language: "cpp", uiType: "console" });
    expect(c.deliverable).toBe("console");
    expect(c.hardRequirements.join("|")).toContain("撞墙或撞自身后结束");
    expect(c.acceptanceChecks.map((x) => x.kind)).toContain("compile_ok");
    expect(c.forbidden.length).toBe(FORBIDDEN_AI_CODE_SINS.length);
  });

  it("大屏契约要求真实数据与兜底", () => {
    const c = buildIntentContract("做个销售数据大屏看板");
    expect(c.deliverable).toBe("dashboard");
    expect(c.hardRequirements.join("|")).toContain("异常/空数据有兜底显示");
  });

  it("网页类不强制编译", () => {
    const c = buildIntentContract("做一个登录页");
    expect(c.acceptanceChecks.some((x) => x.kind === "compile_ok")).toBe(false);
  });

  it("口水需求也有兜底硬需求", () => {
    const c = buildIntentContract("随便弄个东西");
    expect(c.hardRequirements[0]).toBe("交付物可启动且功能与需求描述一致");
  });

  it("contractBrief 含交付物与禁止项", () => {
    const brief = contractBrief(buildIntentContract("写个贪吃蛇"));
    expect(brief).toContain("交付物：game");
    expect(brief).toContain("禁止");
  });
});

describe("mechanicalCheck", () => {
  it("没产物直接判死", () => {
    const r = mechanicalCheck(buildIntentContract("写个贪吃蛇"), { files: [] });
    expect(r.ok).toBe(false);
    expect(r.failures[0].id).toBe("artifact_exists");
  });

  it("空文件判死", () => {
    const r = mechanicalCheck(buildIntentContract("写个贪吃蛇"), {
      files: [{ path: "a.txt", size: 0 }],
    });
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.id === "artifact_nonempty")).toBe(true);
  });

  it("TODO / 空函数体判死", () => {
    const r = mechanicalCheck(buildIntentContract("写个贪吃蛇"), snap({ files: [{ path: "m.cpp", size: 10, content: "// TODO: 实现\n" }] }));
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.id === "no_todo")).toBe(true);
  });

  it("编译失败判死且带错误", () => {
    const r = mechanicalCheck(buildIntentContract("写一个 C++ 贪吃蛇", { language: "cpp" }), snap({ compiled: false, lastError: "undefined reference to WinMain" }));
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.id === "compile_ok" && f.detail?.includes("WinMain"))).toBe(true);
  });

  it("编译未执行记 skipped 而不是冒充通过", () => {
    const r = mechanicalCheck(buildIntentContract("写一个 C++ 贪吃蛇", { language: "cpp" }), snap());
    expect(r.skipped).toContain("compile_ok");
    expect(r.skipped).toContain("run_no_error");
  });

  it("全过才算 ok", () => {
    const r = mechanicalCheck(buildIntentContract("写一个 C++ 贪吃蛇", { language: "cpp" }), snap({ compiled: true, runOk: true }));
    expect(r.ok).toBe(true);
    expect(r.failures).toHaveLength(0);
  });

  it("需求点一个都没体现时判死", () => {
    const r = mechanicalCheck(buildIntentContract("打地鼠"), {
      files: [{ path: "x.html", size: 5, content: "<html></html>" }],
    });
    expect(r.failures.some((f) => f.id === "has_required_words")).toBe(true);
  });
});
