// P0-2 错误结构化单测：g++ / ld stderr → 分类诊断 → 定点修复 Prompt / 失败指纹
import { describe, expect, it } from "vitest";
import {
  buildRepairPrompt,
  classifyMessage,
  failureFingerprint,
  parseCompilerOutput,
  summarizeDiagnostics,
} from "../src/stores/diagnostics";

const HEADER_ERR = [
  "D:\\proj\\src\\main.cpp:3:10: fatal error: GL/glut.h: No such file or directory",
  " #include <GL/glut.h>",
  "          ^~~~~~~~~~~~",
  "compilation terminated.",
].join("\n");

const SYNTAX_ERR = [
  "D:/proj/src/main.cpp:12:5: error: expected ';' before '}' token",
  "   12 | }",
  "      |     ^",
].join("\n");

const LINK_ERR = [
  "C:\\mingw\\bin\\ld.exe: C:\\proj\\src\\main.o:main.cpp:(.text+0x1a): undefined reference to `WinMain'",
  "collect2.exe: error: ld returned 1 exit status",
].join("\n");

describe("parseCompilerOutput · 文件 / 行 / 分类", () => {
  it("Windows 盘符路径 + 缺头文件 → missing_header", () => {
    const d = parseCompilerOutput(HEADER_ERR);
    expect(d).toHaveLength(1);
    expect(d[0].category).toBe("missing_header");
    expect(d[0].file).toBe("D:/proj/src/main.cpp");
    expect(d[0].line).toBe(3);
    expect(d[0].column).toBe(10);
    expect(d[0].severity).toBe("fatal");
    expect(d[0].message).toContain("GL/glut.h");
  });

  it("语法错误 → syntax，并保留行号", () => {
    const d = parseCompilerOutput(SYNTAX_ERR);
    expect(d[0].category).toBe("syntax");
    expect(d[0].line).toBe(12);
    expect(d[0].message).toContain("expected ';'");
  });

  it("链接错误（无行号）→ link_symbol，且 ld returned 汇总排后", () => {
    const d = parseCompilerOutput(LINK_ERR);
    const undef = d.find((x) => x.category === "link_symbol" && /WinMain/.test(x.message));
    expect(undef).toBeTruthy();
    expect(undef?.file).toBe("");
    const last = d[d.length - 1];
    expect(last.message).toMatch(/ld returned/);
  });

  it("缺链接库 → missing_lib", () => {
    const d = parseCompilerOutput("ld.exe: cannot find -lGL");
    expect(d[0].category).toBe("missing_lib");
    expect(d[0].message).toContain("-lGL");
  });

  it("有 error 时丢弃 warning / note，并去重", () => {
    const text = [
      "main.cpp:1:1: warning: unused variable 'x'",
      SYNTAX_ERR,
      SYNTAX_ERR,
    ].join("\n");
    const d = parseCompilerOutput(text);
    expect(d).toHaveLength(1);
    expect(d[0].severity).toBe("error");
  });

  it("工具链 / 环境错误可被识别", () => {
    expect(classifyMessage("'g++' is not recognized as an internal or external command")).toBe("toolchain");
    expect(classifyMessage("MISSING_QT_ENV: Qt 未配置")).toBe("env");
    expect(classifyMessage("converting to execution character set: Illegal byte sequence")).toBe("encoding");
  });

  it("空输入 → 空数组", () => {
    expect(parseCompilerOutput("")).toEqual([]);
  });
});

describe("failureFingerprint · 行号漂移不影响同一错误判定", () => {
  it("同一错误移动行号 → 指纹不变", () => {
    const a = parseCompilerOutput("main.cpp:12:5: error: expected ';' before '}' token");
    const b = parseCompilerOutput("main.cpp:98:9: error: expected ';' before '}' token");
    expect(failureFingerprint(a)).toBe(failureFingerprint(b));
  });

  it("不同分类 → 指纹不同", () => {
    const a = parseCompilerOutput(SYNTAX_ERR);
    const b = parseCompilerOutput(HEADER_ERR);
    expect(failureFingerprint(a)).not.toBe(failureFingerprint(b));
  });
});

describe("buildRepairPrompt · 定点修复指令", () => {
  it("包含诊断条目、对应分类规则与失败指纹", () => {
    const d = parseCompilerOutput(HEADER_ERR);
    const p = buildRepairPrompt(d, { language: "cpp" });
    expect(p).toContain("结构化诊断");
    expect(p).toContain("[missing_header]");
    expect(p).toContain("缺头文件");
    expect(p).toContain("失败指纹");
    expect(p).toContain("完整代码块");
  });

  it("同指纹再次出现 → 输出「重复失败告警」逼迫换路径", () => {
    const d = parseCompilerOutput(SYNTAX_ERR);
    const fp = failureFingerprint(d);
    const p = buildRepairPrompt(d, { fingerprint: fp, previousFingerprints: [fp] });
    expect(p).toContain("重复失败告警");
  });

  it("无诊断 → 空串（调用方回退整段报错）", () => {
    expect(buildRepairPrompt([], {})).toBe("");
  });
});

describe("summarizeDiagnostics · 日志摘要", () => {
  it("输出分类计数与首个诊断", () => {
    const d = parseCompilerOutput(`${HEADER_ERR}\n${SYNTAX_ERR}`);
    const s = summarizeDiagnostics(d);
    expect(s).toContain("2 条错误");
    expect(s).toContain("missing_header");
    expect(s).toContain("syntax");
  });
});
