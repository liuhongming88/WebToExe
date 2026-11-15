// 结构化错误：解析编译器输出为「文件 + 行号 + 建议」，并把构建失败包装成 COMPILE_ERROR。
import { describe, expect, it } from "vitest";
import {
  parseCompilerDiagnostics,
  structureBuildFailure,
  suggestFixFor,
  toolError,
} from "../src/stores/toolError";

describe("parseCompilerDiagnostics", () => {
  it("g++ 带行列：解析出文件/行/列与建议", () => {
    const d = parseCompilerDiagnostics("src/main.cpp:12:5: error: 'x' was not declared in this scope");
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      file: "src/main.cpp",
      line: 12,
      column: 5,
      severity: "error",
    });
    expect(d[0].suggestion).toContain("未声明");
  });

  it("g++ 不带列号也能解析", () => {
    const d = parseCompilerDiagnostics("main.cpp:7: error: expected ';' before '}' token");
    expect(d[0]).toMatchObject({ file: "main.cpp", line: 7, column: undefined });
    expect(d[0].suggestion).toContain("分号");
  });

  it("MSVC 格式", () => {
    const d = parseCompilerDiagnostics("main.cpp(9,3): error C2065: 'x': undeclared identifier");
    expect(d[0]).toMatchObject({ file: "main.cpp", line: 9, column: 3 });
    expect(d[0].message).toContain("undeclared identifier");
  });

  it("TypeScript 格式", () => {
    const d = parseCompilerDiagnostics("src/a.ts(4,11): error TS2322: Type 'string' is not assignable");
    expect(d[0]).toMatchObject({ file: "src/a.ts", line: 4, column: 11, severity: "error" });
  });

  it("warning 标记为 warning，不与 error 混淆", () => {
    const d = parseCompilerDiagnostics("src/a.cpp:3:1: warning: unused variable 'v'");
    expect(d[0].severity).toBe("warning");
  });

  it("链接器噪声/空行不产生诊断（不硬编位置）", () => {
    expect(parseCompilerDiagnostics("\n\ncollect2.exe: error: ld returned 1 exit status\n")).toEqual([]);
    expect(parseCompilerDiagnostics("")).toEqual([]);
  });

  it("可混合解析多条诊断", () => {
    const out = parseCompilerDiagnostics(
      [
        "warning: unused variable 'a'",
        "src/a.cpp:3:1: error: expected '}'",
        "src/b.cpp:10:2: error: 'y' was not declared in this scope",
      ].join("\n"),
    );
    expect(out).toHaveLength(2);
    expect(out.map((d) => d.file)).toEqual(["src/a.cpp", "src/b.cpp"]);
  });
});

describe("suggestFixFor", () => {
  it("未命中模式时不硬编建议", () => {
    expect(suggestFixFor("something totally unknown happened")).toBeUndefined();
  });

  it("命中头文件缺失给出平台约束提示", () => {
    expect(suggestFixFor("fatal error: GL/glut.h: No such file or directory")).toContain("禁止第三方图形库");
  });
});

describe("structureBuildFailure", () => {
  it("取首个 error（跳过 warning），已定位时不再重复携带 raw", () => {
    const s = structureBuildFailure({
      code: "BUILD_FAILED",
      error: "warning: unused variable 'a'\nsrc/a.cpp:3:1: error: expected '}'\ncollect2: error: ld returned 1",
    });
    expect(s.code).toBe("COMPILE_ERROR");
    expect(s.message).toContain("src/a.cpp:3:1");
    expect(s.context.file).toBe("src/a.cpp");
    expect(s.context.line).toBe(3);
    expect(s.context.suggestion).toBeTruthy();
    // 结构已能定位，重复回灌原始输出只会翻倍 Token
    expect(s.context.raw).toBeUndefined();
  });

  it("解析不出诊断时用 raw 兜底", () => {
    const s = structureBuildFailure({ error: "ninja: build stopped: subcommand failed." });
    expect(s.context.raw).toContain("ninja");
  });

  it("无法解析时仍是结构化错误，绝不返回 ok", () => {
    const s = structureBuildFailure({ code: "X", error: "ninja: build stopped: subcommand failed." });
    expect(s.code).toBe("COMPILE_ERROR");
    expect(s.message).toContain("ninja");
    expect(s.context.suggestion).toContain("不要在错误信息不明确时");
  });

  it("raw 超长被截断（不撑爆上下文）", () => {
    const s = structureBuildFailure({ error: "e".repeat(5000) });
    expect(s.context.raw!.length).toBeLessThanOrEqual(2000);
  });

  it("空错误文本也给出可读结论", () => {
    const s = structureBuildFailure({});
    expect(s.code).toBe("COMPILE_ERROR");
    expect(s.message.length).toBeGreaterThan(0);
  });
});

describe("toolError", () => {
  it("携带 code 与 context，供 executeTool 原样保留", () => {
    const e = toolError("COMPILE_ERROR", "boom", { file: "a.cpp", line: 1, suggestion: "补分号" }) as Error & {
      code: string;
      context: { file: string };
    };
    expect(e.code).toBe("COMPILE_ERROR");
    expect(e.context.file).toBe("a.cpp");
    expect(e.message).toBe("boom");
  });
});
