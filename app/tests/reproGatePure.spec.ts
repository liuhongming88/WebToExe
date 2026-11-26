import { describe, expect, it } from "vitest";
import {
  buildReproCard,
  buildReproCardMd,
  classifyFailureSignal,
  inferCommand,
  inferEnv,
  inferExpected,
  inferInput,
  isReproReady,
  missingReproFields,
  reproHash,
} from "../src/stores/reproGatePure";

describe("classifyFailureSignal", () => {
  it("编译错误归 compile（error: + 文件行）", () => {
    expect(classifyFailureSignal("src/main.cpp:12:5: error: 'x' was not declared")).toBe(
      "compile",
    );
  });
  it("链接错误归 compile（undefined reference）", () => {
    expect(classifyFailureSignal("undefined reference to `WinMain@16'")).toBe("compile");
  });
  it("ld 返回码归 compile", () => {
    expect(classifyFailureSignal("collect2: ld returned 1 exit status")).toBe("compile");
  });
  it("闪退归 runtime", () => {
    expect(classifyFailureSignal("双击 exe 直接闪退")).toBe("runtime");
  });
  it("segfault 归 runtime", () => {
    expect(classifyFailureSignal("Segmentation fault (core dumped)")).toBe("runtime");
  });
  it("没反应归 behavior", () => {
    expect(classifyFailureSignal("运行后没反应，界面空白")).toBe("behavior");
  });
  it("输出不对归 behavior", () => {
    expect(classifyFailureSignal("输出的结果不对，期望是 42 但实际是 0")).toBe("behavior");
  });
  it("无法归类归 unknown", () => {
    expect(classifyFailureSignal("很奇怪，总之不行")).toBe("unknown");
  });
});

describe("buildReproCard", () => {
  it("从原文提取命令/输入/期望", () => {
    const card = buildReproCard("runtime", {
      detail:
        "运行 app.exe 后闪退。输入 123，期望显示结果，实际直接退出。Windows 11，g++ 编译",
      language: "cpp",
    });
    expect(card.command).toContain("app.exe");
    expect(card.input).toBe("123");
    expect(card.expected).toContain("显示结果");
    expect(card.actual).toContain("闪退");
    expect(card.env).toContain("Windows 11");
    expect(card.env).toContain("g++");
  });
  it("命令推不到时用 cpp 语言兜底", () => {
    const card = buildReproCard("runtime", { detail: "直接崩了", language: "cpp" });
    expect(card.command).toContain(".exe");
  });
  it("无语言且推不到命令时命令为空", () => {
    const card = buildReproCard("runtime", { detail: "直接崩了" });
    expect(card.command).toBe("");
  });
});

describe("isReproReady / missingReproFields", () => {
  it("四条齐才算 ready", () => {
    expect(
      isReproReady({
        command: "运行 a.exe",
        input: "123",
        expected: "显示结果",
        actual: "闪退",
        env: "Windows 11",
      }),
    ).toBe(true);
  });
  it("缺 input 即 not ready 且点名缺项", () => {
    const card = {
      command: "运行 a.exe",
      input: "",
      expected: "显示结果",
      actual: "闪退",
      env: "",
    };
    expect(isReproReady(card)).toBe(false);
    expect(missingReproFields(card)).toEqual(["触发输入"]);
  });
  it("env 缺失不影响 ready", () => {
    expect(
      isReproReady({ command: "a", input: "b", expected: "c", actual: "d", env: "" }),
    ).toBe(true);
  });
});

describe("reproHash", () => {
  it("相同输入产出稳定 8 位 hex", () => {
    const h = reproHash("闪退");
    expect(h).toMatch(/^[0-9a-f]{8}$/);
    expect(reproHash("闪退")).toBe(h);
  });
  it("不同输入产出不同 hash", () => {
    expect(reproHash("闪退")).not.toBe(reproHash("没反应"));
  });
});

describe("buildReproCardMd", () => {
  it("包含复现四要素与原始失败信息", () => {
    const md = buildReproCardMd(
      { command: "run a", input: "1", expected: "ok", actual: "crash", env: "win" },
      "runtime",
      "raw error detail",
    );
    expect(md).toContain("复现卡");
    expect(md).toContain("复现命令：run a");
    expect(md).toContain("raw error detail");
  });
});
