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

describe("scanSources · 审查修复回归（P1-1/P1-2/P2-5/P2-6/P2-11）", () => {
  it("P1-1 同行出现 process.env 不再把真密钥洗白（占位反证只判命中值）", () => {
    const r = scanSources([
      { path: "src/config.ts", code: 'const apiKey = "SK_REAL_1234567890abcdef"; const host = process.env.HOST;' },
    ]);
    const hit = r.findings.find((f) => f.rule === "hardcoded-secret");
    expect(hit?.verdict).toBe("confirmed");
    expect(r.blocked).toBe(true);
  });

  it("P1-1 同行出现 JSX <div> 不再把 eval 洗白", () => {
    const r = scanSources([
      { path: "src/view.tsx", code: "eval(userInput); const el = <div>hi</div>;" },
    ]);
    const hit = r.findings.find((f) => f.rule === "dynamic-eval");
    expect(hit?.verdict).toBe("confirmed");
    expect(r.blocked).toBe(true);
  });

  it("P1-1 同行出现模板插值 ${...} 不再把真密钥洗白", () => {
    const r = scanSources([
      { path: "src/config.ts", code: 'const apiKey = "SK_REAL_1234567890abcdef"; const label = `${USER_NAME}`;' },
    ]);
    expect(r.findings.find((f) => f.rule === "hardcoded-secret")?.verdict).toBe("confirmed");
    expect(r.blocked).toBe(true);
  });

  it("P1-2 Node 模板字符串命令注入必须命中 shell-injection", () => {
    const r = scanSources([
      { path: "src/run.ts", code: "child_process.exec(`cmd ${userInput}`);" },
    ]);
    expect(r.findings.some((f) => f.rule === "shell-injection")).toBe(true);
  });

  it("P1-2 Python f-string 命令注入必须命中 shell-injection", () => {
    const r = scanSources([
      { path: "src/run.py", code: 'os.system(f"rm -rf {user_dir}")' },
    ]);
    expect(r.findings.some((f) => f.rule === "shell-injection")).toBe(true);
  });

  it("P1-2 Python %-格式化命令注入必须命中 shell-injection", () => {
    const r = scanSources([
      { path: "src/run.py", code: 'os.system("rm -rf %s" % user_dir)' },
    ]);
    expect(r.findings.some((f) => f.rule === "shell-injection")).toBe(true);
  });

  it("P2-5 带点的 JWT 凭据命中 hardcoded-secret（旧字符集不含 . 会漏检）", () => {
    const r = scanSources([
      { path: "src/auth.ts", code: 'const apiKey = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123signature";' },
    ]);
    expect(r.findings.some((f) => f.rule === "hardcoded-secret")).toBe(true);
  });

  it("P2-6 scannedFiles 只数实际扫描（跳过空 code）", () => {
    const r = scanSources([
      { path: "src/a.ts", code: "const a = 1;" },
      { path: "src/empty.ts", code: "" },
      { path: "src/b.ts", code: "const b = 2;" },
    ]);
    expect(r.scannedFiles).toBe(2);
    expect(r.scannedLines).toBe(2);
  });

  it("P2-11 报告的「已反证排除」只数 refuted，不混入被截断的待复核项", () => {
    const code = [
      '// 这里不能写 eval(input)', // 注释 → refuted
      'const api_key = "sk-abcdefghijklmnop123456";', // confirmed
      'const api_key = "sk-another-real-value-987654321";', // confirmed
    ].join("\n");
    const r = scanSources([{ path: "src/mix.ts", code }]);
    const text = formatScanReport(r, 1);
    expect(text).toContain("另有 1 条已反证排除");
    expect(text).toContain("因条数上限未列出");
  });
});

describe("scanSources · 跨行窗口补报（P2-6）", () => {
  it("os.system( 与拼接分处两行 → 跨行命中 shell-injection，行号定位到调用行", () => {
    const r = scanSources([
      {
        path: "src/run.py",
        code: ["def run(user_dir):", "    os.system(", "        'rm -rf ' + user_dir", "    )"].join("\n"),
      },
    ]);
    const hit = r.findings.find((f) => f.rule === "shell-injection");
    expect(hit?.verdict).toBe("confirmed");
    expect(hit?.line).toBe(2); // 锚点行 = os.system 所在行
    expect(hit?.snippet).toContain("跨行拼接");
    expect(r.blocked).toBe(true);
  });

  it("child_process.exec( 与模板插值跨行 → 命中", () => {
    const r = scanSources([
      {
        path: "src/run.ts",
        code: ["function go(user) {", "  child_process.exec(", "    `ls ${user}`", "  );", "}"].join("\n"),
      },
    ]);
    expect(r.findings.some((f) => f.rule === "shell-injection")).toBe(true);
  });

  it("exec 已闭合 + 无关后续行 + → 不误报（括号配平）", () => {
    const r = scanSources([
      {
        path: "src/ok.ts",
        code: [
          "const out = child_process.exec(cmd);",
          "const label = 'a' + b;",
          "const more = x + y;",
        ].join("\n"),
      },
    ]);
    expect(r.findings.filter((f) => f.rule === "shell-injection")).toHaveLength(0);
    expect(r.blocked).toBe(false);
  });

  it("SQL 字符串跨行续写 + 拼接 → 命中 sql-concat", () => {
    const r = scanSources([
      {
        path: "src/db.py",
        code: ['q = "SELECT * FROM users WHERE name = \'"', "    + name + \"'\""].join("\n"),
      },
    ]);
    expect(r.findings.some((f) => f.rule === "sql-concat")).toBe(true);
  });

  it("单行已命中时窗口不重复补报（无重复条目）", () => {
    const r = scanSources([
      { path: "src/run.py", code: 'os.system("ls " + user_input)' },
    ]);
    const hits = r.findings.filter((f) => f.rule === "shell-injection");
    expect(hits).toHaveLength(1); // 单行命中，不额外补报
  });
});
