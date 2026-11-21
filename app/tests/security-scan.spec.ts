// @Security 出包前源码扫描：规则命中 / 防守者反证 / 仲裁阻断
import { describe, expect, it } from "vitest";
import { formatScanReport, scanSources } from "../src/utils/securityScan";

describe("scanSources · 攻击者主张", () => {
  it("明文密钥判为 critical 并阻断出包", () => {
    const r = scanSources([
      { path: "src/config.ts", code: 'const api_key = "sk-abcdefghijklmnop123456";' },
    ]);
    const hit = r.findings.find((f) => f.rule === "hardcoded-secret");
    expect(hit?.level).toBe("critical");
    expect(hit?.verdict).toBe("confirmed");
    expect(r.blocked).toBe(true);
  });

  it("外部输入进 eval 判为 confirmed", () => {
    const r = scanSources([{ path: "src/run.ts", code: "function run(input) { return eval(input); }" }]);
    const hit = r.findings.find((f) => f.rule === "dynamic-eval");
    expect(hit?.verdict).toBe("confirmed");
    expect(r.blocked).toBe(true);
  });

  it("SQL 字符串拼接判为 high，不阻断但出现在报告里", () => {
    const r = scanSources([
      { path: "src/db.py", code: 'q = "SELECT * FROM users WHERE name = \'" + name + "\'"' },
    ]);
    const hit = r.findings.find((f) => f.rule === "sql-concat");
    expect(hit?.level).toBe("high");
    expect(r.blocked).toBe(false);
  });
});

describe("scanSources · 防守者反证", () => {
  it("注释里的 eval 被反证排除，不计风险", () => {
    const r = scanSources([{ path: "src/a.ts", code: "// 这里绝不能写 eval(input)，历史上有人这么干过" }]);
    const hit = r.findings.find((f) => f.rule === "dynamic-eval");
    expect(hit?.verdict).toBe("refuted");
    expect(r.blocked).toBe(false);
  });

  it("占位样式的密钥值降级为待复核，不阻断", () => {
    const r = scanSources([
      { path: "src/svc.ts", code: 'const apiKey = "sk-your-api-key-placeholder";' },
    ]);
    const hit = r.findings.find((f) => f.rule === "hardcoded-secret");
    expect(hit?.verdict).toBe("needs_review");
    expect(r.blocked).toBe(false);
  });

  it("测试文件里的注入样例只降级、不阻断", () => {
    const r = scanSources([
      { path: "tests/inject.ts", code: 'const api_key = "sk-testvalue0000000000";' },
    ]);
    const hit = r.findings.find((f) => f.rule === "hardcoded-secret");
    expect(hit?.verdict).toBe("needs_review");
    expect(r.blocked).toBe(false);
  });
});

describe("scanSources · 边界与报告", () => {
  it("干净源码零命中", () => {
    const r = scanSources([
      { path: "src/ok.ts", code: "export function add(a: number, b: number) { return a + b; }" },
    ]);
    expect(r.findings).toHaveLength(0);
    expect(r.scannedFiles).toBe(1);
    expect(r.scannedLines).toBe(1);
    expect(r.summary).toContain("未发现");
  });

  it("同一行同规则只记一条", () => {
    const r = scanSources([{ path: "a.ts", code: "el.innerHTML = data;" }]);
    const xss = r.findings.filter((f) => f.rule === "xss-innerhtml");
    expect(xss).toHaveLength(1);
  });

  it("报告列出确认项与修复建议", () => {
    const r = scanSources([{ path: "src/x.ts", code: 'const password = "supersecretpassword123";' }]);
    const text = formatScanReport(r);
    expect(text).toContain("hardcoded-secret");
    expect(text).toContain("修复：");
  });
});
