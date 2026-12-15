// @vitest-environment jsdom
// exe 插件安全门禁（V9.3.1 补齐）：导入侧黑名单（Rust）+ 运行侧可执行路径黄卡确认。
// 前端只测纯函数 isExecutablePathTarget（黄卡确认的触发判定）与 open_app 注册风险级。
import { describe, expect, it } from "vitest";
import { isExecutablePathTarget, riskOfTool } from "../src/stores/toolRegistry";

describe("open_app 运行侧可执行路径判定（黄卡确认触发）", () => {
  it("可执行文件路径 → 需确认（拖入的 exe 插件 / 用户目录 .exe 等外来代码）", () => {
    expect(isExecutablePathTarget("C:\\apps\\mytool.exe")).toBe(true);
    expect(isExecutablePathTarget("C:/apps/mytool.exe")).toBe(true);
    expect(isExecutablePathTarget("C:\\Windows\\System32\\cmd.exe")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\run.bat")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\run.cmd")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\setup.ps1")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\evil.scr")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\evil.msi")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\evil.hta")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\evil.com")).toBe(true);
    expect(isExecutablePathTarget("notepad.exe")).toBe(true); // 裸名带 .exe 也算路径形态
  });

  it("白名单裸应用名 → 不需确认；任意路径形态（含非 exe 路径）→ 保守确认", () => {
    expect(isExecutablePathTarget("chrome")).toBe(false);
    expect(isExecutablePathTarget("notepad")).toBe(false);
    expect(isExecutablePathTarget("explorer")).toBe(false);
    expect(isExecutablePathTarget("cmd")).toBe(false); // 裸名不是路径形态（后端白名单已移除 cmd）
    expect(isExecutablePathTarget("")).toBe(false);
    expect(isExecutablePathTarget("   ")).toBe(false);
    // 路径形态一律确认（保守）：open_app 只拉可执行文件，非白名单路径都是「运行外来代码」，
    // 即使是 .txt/.md 路径也应先过黄卡（无害但安全默认）。
    expect(isExecutablePathTarget("C:\\x\\report.txt")).toBe(true);
    expect(isExecutablePathTarget("C:\\x\\readme.md")).toBe(true);
  });
});

describe("open_app 注册风险级", () => {
  it("open_app 为 medium（默认有副作用但不危险）→ 由 executor 内可执行路径判定补确认", () => {
    expect(riskOfTool("open_app")).toBe("medium");
  });
});
