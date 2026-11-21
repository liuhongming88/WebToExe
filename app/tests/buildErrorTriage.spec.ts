// 编译报错分诊：类别判定 / 证据摘取 / 修复指令
import { describe, expect, it } from "vitest";
import { triageBuildError, triageRepairInstruction } from "../src/utils/buildErrorTriage";

describe("triageBuildError · 类别判定", () => {
  it("g++ 缺头文件判为依赖缺失，而不是语法错", () => {
    const t = triageBuildError(
      "main.cpp:3:10: fatal error: iostream: No such file or directory\n#include <iostream>\ncompilation terminated.",
    );
    expect(t.kind).toBe("dependency");
  });

  it("undefined reference 判为链接错误", () => {
    const t = triageBuildError(
      "C:\\tmp\\a.cpp:(.text+0x1c): undefined reference to `foo(int)'\ncollect2.exe: error: ld returned 1 exit status",
    );
    expect(t.kind).toBe("linker");
  });

  it("缺分号判为语法错误", () => {
    const t = triageBuildError("main.cpp: In function 'int main()':\nmain.cpp:5:5: error: expected ';' before 'return'");
    expect(t.kind).toBe("syntax");
  });

  it("中文全角符号导致的语法错误也能认出来", () => {
    const t = triageBuildError("错误：语法错误: 意外的标记，应为“;”");
    expect(t.kind).toBe("syntax");
  });

  it("未声明标识符判为类型/未声明", () => {
    const t = triageBuildError("main.cpp:7:5: error: 'cout' was not declared in this scope");
    expect(t.kind).toBe("type");
  });

  it("命令不存在判为工具链缺失", () => {
    const t = triageBuildError("'g++' 不是内部或外部命令，也不是可运行的程序");
    expect(t.kind).toBe("toolchain");
  });

  it("文件被占用（os error 5）判为环境问题，优先级高于语法", () => {
    const t = triageBuildError("failed to write web-to-exe.exe: os error 5 (拒绝访问)\nerror: expected ';'");
    expect(t.kind).toBe("environment");
  });

  it("NULL 指针崩溃判为运行时", () => {
    const t = triageBuildError("Segmentation fault (core dumped)");
    expect(t.kind).toBe("runtime");
  });

  it("无法识别时返回 unknown，不硬套类别", () => {
    const t = triageBuildError("build aborted by user");
    expect(t.kind).toBe("unknown");
  });

  it("空文本返回 unknown 且不产出证据", () => {
    const t = triageBuildError("   ");
    expect(t.kind).toBe("unknown");
    expect(t.evidence).toEqual([]);
  });
});

describe("triageBuildError · 证据摘取", () => {
  it("最多取 3 条证据，且跳过纯统计行", () => {
    const text = [
      "3 errors generated.",
      "a.cpp:1:1: error: x",
      "a.cpp:2:1: error: y",
      "a.cpp:3:1: error: z",
      "a.cpp:4:1: error: w",
    ].join("\n");
    const t = triageBuildError(text);
    expect(t.evidence).toHaveLength(3);
    expect(t.evidence[0]).toContain("a.cpp:1");
    expect(t.evidence.some((e) => /errors generated/.test(e))).toBe(false);
  });

  it("证据行裁到 120 字以内，避免回传整段", () => {
    const long = `x.cpp:1:1: error: ${"很长的报错描述".repeat(30)}`;
    const t = triageBuildError(long);
    expect(t.evidence[0].length).toBeLessThanOrEqual(121);
  });

  it("logLine 带类别名与首条证据", () => {
    const t = triageBuildError("a.cpp:1:1: error: expected ';' before '}'");
    expect(t.logLine).toContain("语法错误");
    expect(t.logLine).toContain("a.cpp:1");
  });
});

describe("triageRepairInstruction", () => {
  it("语法类指令禁止改结构，并带上证据行", () => {
    const t = triageBuildError("a.cpp:5:5: error: expected ';' before 'return'");
    const s = triageRepairInstruction(t);
    expect(s).toContain("本轮只做语法修复");
    expect(s).toContain("禁止改结构");
    expect(s).toContain("a.cpp:5:5");
  });

  it("依赖类指令禁止删功能绕过", () => {
    const t = triageBuildError("fatal error: 'vector' file not found");
    expect(triageRepairInstruction(t)).toContain("禁止删掉用到该依赖的功能");
  });

  it("环境类指令指向占用/权限而不是业务代码", () => {
    const t = triageBuildError("failed to write app.exe: os error 5");
    const s = triageRepairInstruction(t);
    expect(s).toContain("环境修复");
    expect(s).toContain("关闭占用进程");
  });

  it("没有证据行时不输出空列表头", () => {
    const t = triageBuildError("unknown failure");
    expect(triageRepairInstruction(t)).not.toContain("关键报错行");
  });
});
