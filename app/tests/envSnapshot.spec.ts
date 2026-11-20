// 环境快照强制注入（第 1 条）：buildEnvLine 单行结构化 [Environment: Files=..., Tools=..., OS=...]
import { describe, expect, it } from "vitest";
import { buildEnvLine, type EnvSnapshot } from "../src/stores/envSnapshot";

function snap(partial: Partial<EnvSnapshot>): EnvSnapshot {
  return {
    at: Date.now(),
    root: "D:/proj",
    language: "cpp",
    runtimes: [],
    project: null,
    lastCompileError: "",
    ...partial,
  };
}

describe("buildEnvLine（强制状态注入）", () => {
  it("快照为 null 返回未知占位", () => {
    expect(buildEnvLine(null)).toBe("[Environment: Files=未知, Tools=未知, OS=未知]");
  });

  it("完整快照格式化为单行 Files/Tools/OS", () => {
    const s = snap({
      language: "cpp",
      runtimes: [
        { id: "mingw", label: "MinGW GCC", state: "ready", version: "13.2" },
        { id: "node", label: "Node.js", state: "ready", version: "20" },
        { id: "python", label: "Python", state: "missing" },
      ],
      project: { exists: true, sourceFiles: 42, topEntries: 7, preview: [], looksLikeInstallDir: false, reason: "ok" },
    });
    const line = buildEnvLine(s);
    expect(line).toContain("[Environment:");
    expect(line).toContain("Files=42源文件/7顶层");
    expect(line).toContain("Tools=MinGW GCC+Node.js");
    expect(line).toContain("OS=cpp");
    // 单行：无换行
    expect(line).not.toContain("\n");
  });

  it("无就绪运行时显示占位", () => {
    const s = snap({
      runtimes: [
        { id: "qt", label: "Qt", state: "error" },
        { id: "python", label: "Python", state: "missing" },
      ],
    });
    expect(buildEnvLine(s)).toContain("Tools=无就绪运行时");
  });

  it("项目未探测显示未探测", () => {
    const s = snap({ project: null });
    expect(buildEnvLine(s)).toContain("Files=未探测");
  });

  it("未知语言显示未知", () => {
    const s = snap({ language: "" });
    expect(buildEnvLine(s)).toContain("OS=未知");
  });
});
