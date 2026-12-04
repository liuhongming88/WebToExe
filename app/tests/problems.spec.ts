// P0-2 诊断面板：路径归一化 + GCC stderr → 可跳转问题列表。
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { toProjectRel, useProblemsStore } from "../src/stores/problems";
import { lspDiagnosticsToStructured } from "../src/stores/diagnostics";

describe("problems store · P0-2 诊断面板", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("toProjectRel：去项目根前缀、统一正斜杠、纯文件名归入 src/", () => {
    expect(toProjectRel("E:\\proj\\src\\main.cpp", "E:/proj")).toBe("src/main.cpp");
    expect(toProjectRel("e:/proj/src/a.cpp", "E:\\proj")).toBe("src/a.cpp");
    expect(toProjectRel("main.cpp", "E:\\proj")).toBe("src/main.cpp");
    expect(toProjectRel("", "E:\\proj")).toBe("");
  });

  it("解析 GCC stderr：相对路径 + 行列号 + 去重 + 错误计数", () => {
    const root = "E:\\proj";
    const stderr = [
      "E:\\proj\\src\\main.cpp:12:5: error: expected ';' before 'return'",
      "E:\\proj\\src\\main.cpp:12:5: error: expected ';' before 'return'",
      "E:\\proj\\src\\util.cpp:3:1: warning: unused variable 'x'",
      "collect2.exe: error: ld returned 1 exit status",
    ].join("\n");
    const s = useProblemsStore();
    s.setFromText(root, stderr);

    const main = s.items.find((p) => p.file === "src/main.cpp" && p.line === 12);
    expect(main, JSON.stringify(s.items)).toBeTruthy();
    expect(main!.column).toBe(5);
    // 同一行同一消息只保留一条
    expect(s.items.filter((p) => p.file === "src/main.cpp" && p.line === 12)).toHaveLength(1);
    expect(s.errorCount).toBeGreaterThanOrEqual(2); // main.cpp + 链接错误
    expect(s.root).toBe(root);
  });

  it("非 GCC 输出兜底一条原文错误；构建成功调用 clear 清空", () => {
    const s = useProblemsStore();
    s.setFromText("E:\\proj", "Traceback (most recent call last):\n  File \"src/main.py\", line 3");
    expect(s.items).toHaveLength(1);
    expect(s.items[0].severity).toBe("error");
    expect(s.items[0].file).toBe("");

    s.clear("E:\\proj");
    expect(s.items).toHaveLength(0);
  });

  it("LSP 语义诊断 → StructuredDiagnostic → 问题面板并入（0-based→1-based 偏移）", () => {
    const s = useProblemsStore();
    const lspDiags = [
      {
        uri: "file:///E:/proj/src/main.cpp",
        range: { start: { line: 11, character: 4 }, end: { line: 11, character: 20 } },
        severity: 1,
        message: "expected ';' before 'return'",
        source: "cpp",
        code: "syntax",
      },
      {
        uri: "file:///E:/proj/src/main.cpp",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        severity: 2,
        message: "unused variable 'x'",
      },
    ];
    s.setFromLsp("E:\\proj", "file:///E:/proj/src/main.cpp", lspDiags);

    // LSP 0-based → Structured 1-based：line 11 + 1 = 12
    expect(s.items).toHaveLength(2);
    expect(s.items[0].file).toBe("src/main.cpp");
    expect(s.items[0].line).toBe(12);
    expect(s.items[0].column).toBe(5);
    expect(s.items[0].severity).toBe("error");
    expect(s.items[0].code).toBe("syntax");
    expect(s.items[0].message).toBe("expected ';' before 'return'");
    // warning 其次入表且错误优先排序
    expect(s.items[1].severity).toBe("warning");
    expect(s.items[1].line).toBe(1);
    expect(s.root).toBe("E:\\proj");
  });

  it("lspDiagnosticsToStructured：severity/code 兜底与去重由调用方负责", () => {
    const out = lspDiagnosticsToStructured(
      [{ range: { start: { line: 0, character: 0 } }, severity: 1, message: "boom" }],
      "E:\\proj",
    );
    expect(out).toHaveLength(1);
    expect(out[0].line).toBe(1); // 0-based → 1-based
    expect(out[0].column).toBe(1);
    expect(out[0].severity).toBe("error");
    expect(out[0].code).toBe("lsp-semantic");
  });
});
