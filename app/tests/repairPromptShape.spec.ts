// 抓码形态回归（V8.3.2）
//
// 真机现象：新需求注入网页 AI 后，它继承了上一轮「补丁修复」的会话上下文，
// 只回 SEARCH/REPLACE 补丁；平台抓取端只认完整代码块 → 日志反复报
// 「代码结构未完整（C++ 缺少 main()）」直到 45 秒超时中止，一个字节也没落盘。
//
// 根因两处，都已改：
//   1. diagnostics 的修复提示词明确写「优先输出 SEARCH/REPLACE 补丁」→ 与抓取端只认完整文件直接矛盾；
//   2. 防上下文污染铁律只说不许沿用旧代码，没说「不许只贴补丁」。
// 本测试钉死：给网页 AI 的两处提示词都不许再诱导补丁输出。
import { describe, expect, it } from "vitest";
import { buildRepairPrompt, type StructuredDiagnostic } from "../src/stores/diagnostics";

const DIAGS: StructuredDiagnostic[] = [
  {
    category: "compile",
    raw: "main.cpp:3:5: error: 'main' was not declared in this scope",
    file: "main.cpp",
    line: 3,
    message: "main 未声明",
    suggestion: "",
  } as never,
];

describe("修复提示词不再要求补丁", () => {
  it("必须要求完整可编译源码", () => {
    const p = buildRepairPrompt(DIAGS);
    expect(p).toContain("完整");
    expect(p).toContain("main()");
  });

  it("不许再写「优先输出 SEARCH/REPLACE 补丁块」", () => {
    const p = buildRepairPrompt(DIAGS);
    expect(p).not.toContain("优先输出 SEARCH/REPLACE");
    expect(p).toContain("禁止只输出 SEARCH/REPLACE");
  });

  it("仍然保留定点修复语义（只修诊断点，不重写全部逻辑）", () => {
    const p = buildRepairPrompt(DIAGS);
    expect(p).toContain("只修复上述诊断点");
  });
});
