// P0-1 意图结构化（TaskSpec）单测：语言 / UI → 必须满足 / 禁止 / 验收 / 未确定项
import { describe, expect, it } from "vitest";
import { buildTaskSpec, defaultDeliverable, toPromptBlock } from "../src/stores/taskspec";

describe("TaskSpec · C++ / H5 / Python 规格生成", () => {
  it("C++ 窗口程序：强制 Win32 约束 + g++ 验收标准", () => {
    const s = buildTaskSpec("用 C++ 写个带窗口的计数器", {
      language: "cpp",
      ui: "gui",
      gui: true,
      confidence: 90,
      source: "local",
    });
    expect(s.language).toBe("cpp");
    expect(s.ui).toBe("gui");
    expect(s.deliverable).toContain("Win32");
    expect(s.must.join("\n")).toMatch(/消息循环/);
    expect(s.must.join("\n")).toMatch(/#include/);
    expect(s.mustNot.join("\n")).toMatch(/L"/);
    expect(s.acceptance.join("\n")).toMatch(/g\+\+ -std=c\+\+17/);
    expect(s.acceptance.join("\n")).toMatch(/可执行文件/);
  });

  it("H5：单文件 / 断网可运行 / 禁止 C++ 语法", () => {
    const s = buildTaskSpec("做一个数据大屏", { language: "html", ui: "dashboard", confidence: 88 });
    expect(s.ui).toBe("dashboard");
    expect(s.must.join("\n")).toMatch(/单文件 HTML/);
    expect(s.mustNot.join("\n")).toMatch(/http\(s\)|CDN/i);
    expect(s.mustNot.join("\n")).toMatch(/C\+\+ 语法/);
    expect(s.acceptance.join("\n")).toMatch(/DOCTYPE/);
  });

  it("Python：仅标准库 + __main__ 入口", () => {
    const s = buildTaskSpec("写个批量改名脚本", { language: "python", confidence: 75 });
    expect(s.must.join("\n")).toMatch(/标准库/);
    expect(s.must.join("\n")).toMatch(/__main__/);
    expect(s.acceptance.join("\n")).toMatch(/py_compile/);
  });
});

describe("TaskSpec · 未确定项与默认假设", () => {
  it("置信度 < 70 → 标记交付形态未确认", () => {
    const s = buildTaskSpec("随便做个东西", { language: "cpp", confidence: 55 });
    expect(s.unknowns.join("\n")).toContain("置信度 55");
    expect(s.assumptions.length).toBeGreaterThan(0);
  });

  it("依赖不可用 → 未确定项 + 降级假设，避免继续引用缺失库", () => {
    const s = buildTaskSpec("做一个摄像头人脸识别程序", {
      language: "cpp",
      ui: "gui",
      deps: ["opencv"],
      unavailableDeps: ["OpenCV 图像处理库"],
      confidence: 90,
    });
    expect(s.deps).toEqual(["opencv"]);
    expect(s.unknowns.join("\n")).toContain("OpenCV 图像处理库");
    expect(s.assumptions.join("\n")).toMatch(/标准库/);
  });

  it("UI 形态缺失 → 记为未确定项", () => {
    const s = buildTaskSpec("写个工具", { language: "cpp", ui: "", confidence: 90 });
    expect(s.unknowns.join("\n")).toMatch(/UI 形态/);
  });
});

describe("TaskSpec · Prompt 块与稳定性", () => {
  it("toPromptBlock 包含任务 ID / 目标 / 必须满足 / 禁止 / 验收标准", () => {
    const s = buildTaskSpec("用 C++ 写个控制台计算器", { language: "cpp", ui: "console", confidence: 90 });
    const block = toPromptBlock(s);
    expect(block).toContain(s.id);
    expect(block).toContain("目标：");
    expect(block).toContain("必须满足：");
    expect(block).toContain("禁止：");
    expect(block).toContain("验收标准");
    expect(block).toContain("C++17");
  });

  it("同一目标 + 语言 → 同一 ID（便于日志与失败指纹关联）", () => {
    const a = buildTaskSpec("写个计算器", { language: "cpp", confidence: 90 });
    const b = buildTaskSpec("  写个   计算器 ", { language: "cpp", confidence: 90 });
    expect(a.id).toBe(b.id);
    expect(b.goal).toBe("写个 计算器");
  });

  it("默认交付形态按语言 / UI 推导", () => {
    expect(defaultDeliverable("cpp", "console")).toContain("控制台");
    expect(defaultDeliverable("html", "mobile")).toContain("APK");
    expect(defaultDeliverable("html", "dashboard")).toContain("大屏");
    expect(defaultDeliverable("python", "")).toContain("PyInstaller");
  });
});
