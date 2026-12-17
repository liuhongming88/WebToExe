// 一键诊断包：纯函数拼装测试（版本 / 环境 / 日志 / Trace / 最近项目 / Provider）。
// 核心约束：日志只带最近 200 条（防爆）、trace JSON 截断（防爆）、空输入仍产出可读骨架。
import { describe, expect, it } from "vitest";
import {
  buildDiagnosticsText,
  capText,
  LOG_CAP,
  TRACE_CAP,
} from "../src/utils/diagnostics";

const base = {
  app: { version: "9.3.2", platform: "windows" },
  generatedAt: 1700000000000,
};

describe("诊断包：分节与字段", () => {
  it("包含版本 / 平台 / 项目 / Provider / 各分节标题", () => {
    const text = buildDiagnosticsText({
      ...base,
      env: [{ id: "lib:gcc", kind: "lib", present: true, version: "14.2" }],
      logs: [{ time: "12:00:00", tag: "AGENT", level: "info", text: "编译成功" }],
      traceSummaryText: "Trace 会话 t_1 · 3 步 · 全链通过",
      projectRoot: "E:/proj",
      recentProjects: [{ path: "E:/proj" }, { path: "E:/old" }],
      provider: { id: "custom", model: "sensenova-6.8", baseUrl: "https://x" },
      buildStage: "done",
    });
    expect(text).toContain("=== WebToExeLhm 诊断包 ===");
    expect(text).toContain("版本: 9.3.2");
    expect(text).toContain("平台: windows");
    expect(text).toContain("项目: E:/proj");
    expect(text).toContain("Provider: custom · 模型 sensenova-6.8 · https://x");
    expect(text).toContain("=== 环境探测（env_scan） ===");
    expect(text).toContain("[lib] lib:gcc ✅ 存在 · 14.2");
    expect(text).toContain("=== 最近系统日志（最近 1 条 / 共 1 条） ===");
    expect(text).toContain("[12:00:00] [AGENT] [info] 编译成功");
    expect(text).toContain("Trace 会话 t_1 · 3 步 · 全链通过");
    expect(text).toContain("=== 最近项目 ===");
    expect(text).toContain("- E:/proj");
    expect(text).toContain("- E:/old");
  });

  it("未选项目 / 无日志 / 无 Trace 仍产出可读骨架（不报错）", () => {
    const text = buildDiagnosticsText({ ...base, projectRoot: null });
    expect(text).toContain("项目: （未选择项目）");
    expect(text).toContain("（无）");
    expect(text).toContain("（无会话）");
  });
});

describe("诊断包：防爆截断", () => {
  it("日志只带最近 200 条，多的丢弃", () => {
    const logs = Array.from({ length: 500 }, (_, i) => ({
      time: String(i),
      tag: "T",
      level: "info",
      text: `line-${i}`,
    }));
    const text = buildDiagnosticsText({ ...base, logs });
    expect(text).toContain(`最近 ${LOG_CAP} 条 / 共 500 条`);
    expect(text).toContain("line-499");
    expect(text).not.toContain("line-0");
  });

  it("trace JSON 超过 20000 字符截断并标注省略", () => {
    const big = JSON.stringify({ events: Array.from({ length: 5000 }, (_, i) => i) });
    expect(big.length).toBeGreaterThan(TRACE_CAP);
    const text = buildDiagnosticsText({ ...base, traceJson: big });
    expect(text).toContain("已省略");
    expect(text.length).toBeLessThan(TRACE_CAP + 2000);
  });

  it("capText 短文本原样返回，长文本截断", () => {
    expect(capText("abc", 5)).toBe("abc");
    expect(capText("abcdef", 3)).toBe("abc\n…（已省略 3 字符）");
  });
});
