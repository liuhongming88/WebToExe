import { describe, expect, it, vi } from "vitest";
import { buildIntentContract } from "../src/utils/intentContract";
import {
  artifactBrief,
  parseVerdict,
  shouldHaltVerification,
  verifyDeliverable,
  verifySummary,
  VERIFY_FAIL_LIMIT,
} from "../src/utils/independentVerifier";

const contract = buildIntentContract("写一个 C++ 控制台贪吃蛇并编译", { language: "cpp", uiType: "console" });
const goodSnap = {
  files: [
    {
      path: "snake/main.cpp",
      size: 4200,
      // 必须覆盖契约里的短需求词（方向键可控 / 分数），否则机械层就判死
      content: "// 贪吃蛇 方向键可控 分数 得分\nint main(){ return 0; }",
    },
  ],
  compiled: true,
  runOk: true,
};

describe("parseVerdict", () => {
  it("解析裸 JSON 与带围栏的 JSON", () => {
    expect(parseVerdict('{"verdict":"PASS","missing":[],"reasons":["ok"]}')?.verdict).toBe("PASS");
    expect(parseVerdict('```json\n{"verdict":"FAIL","missing":["无暂停"],"reasons":["缺失"]}\n```')?.missing).toEqual(["无暂停"]);
  });

  it("非法输入返回 null，不默认放行", () => {
    expect(parseVerdict("看起来不错")).toBeNull();
    expect(parseVerdict("")).toBeNull();
    expect(parseVerdict('{"verdict":"?"}')?.verdict).toBe("UNKNOWN");
  });

  it("P3 模型多输出一个 JSON/后缀文本 → 只取第一个括号平衡对象，不被污染", () => {
    // 旧贪婪 /{[\s\S]*}/ 会吞到最后一个 }（把解释文字和第二个对象都带进来）→ 解析失败
    const dirty =
      '好的，结论如下：{"verdict":"PASS","missing":[],"reasons":["与契约一致"]} 补充说明：以上仅参考。{"verdict":"FAIL"}';
    expect(parseVerdict(dirty)?.verdict).toBe("PASS");
    // 字符串里含 } 不应提前截断
    const withBrace = '{"verdict":"FAIL","missing":["函数名含 } 括号"],"reasons":["x"]}';
    expect(parseVerdict(withBrace)?.missing).toEqual(["函数名含 } 括号"]);
  });
});

describe("artifactBrief", () => {
  it("列文件、编译运行状态与末次错误", () => {
    const brief = artifactBrief({ ...goodSnap, compiled: false, lastError: "boom" });
    expect(brief).toContain("snake/main.cpp");
    expect(brief).toContain("编译：失败");
    expect(brief).toContain("末次错误：boom");
  });

  it("P2-4 大文件补尾部 + 省略量，校验员能读到 main/return 等末尾证据", () => {
    const big = "A".repeat(2000) + "\nint main(){ return 0; } // 末尾出口";
    const brief = artifactBrief({ files: [{ path: "snake/main.cpp", size: big.length, content: big }] }, 600);
    expect(brief).toContain("中段省略");
    expect(brief).toContain("末尾出口"); // 尾部证据必须可见
    expect(brief.length).toBeLessThan(800); // 仍是摘要，不喂全文
  });
});

describe("verifyDeliverable", () => {
  it("机械判死时绝不调用校验员（省 token 且防解释放行）", async () => {
    const llm = vi.fn();
    const r = await verifyDeliverable({
      contract,
      artifacts: { files: [{ path: "a.cpp", size: 0 }] },
      userNeed: "写贪吃蛇",
      llm,
    });
    expect(r.verdict).toBe("FAIL");
    expect(r.usedLlm).toBe(false);
    expect(llm).not.toHaveBeenCalled();
  });

  it("机械通过 + 校验员 FAIL → FAIL，并带缺失项", async () => {
    const r = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "写贪吃蛇",
      llm: async () => ({ ok: true, content: '{"verdict":"FAIL","missing":["没有撞墙判定"],"reasons":["玩法不完整"]}' }),
    });
    expect(r.verdict).toBe("FAIL");
    expect(r.missing).toContain("没有撞墙判定");
    expect(r.usedLlm).toBe(true);
  });

  it("机械通过 + 校验员 PASS → PASS", async () => {
    const r = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "写贪吃蛇",
      llm: async () => ({ ok: true, content: '{"verdict":"PASS","missing":[],"reasons":["与契约一致"]}' }),
    });
    expect(r.verdict).toBe("PASS");
  });

  it("没有校验员时判 UNKNOWN，不冒充通过", async () => {
    const r = await verifyDeliverable({ contract, artifacts: goodSnap, userNeed: "写贪吃蛇" });
    expect(r.verdict).toBe("UNKNOWN");
    expect(r.usedLlm).toBe(false);
  });

  it("校验员无响应 / 抛异常 / 返回乱码 一律 UNKNOWN", async () => {
    const noResp = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "x",
      llm: async () => ({ ok: false, content: "" }),
    });
    expect(noResp.verdict).toBe("UNKNOWN");

    const thrown = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "x",
      llm: async () => {
        throw new Error("401");
      },
    });
    expect(thrown.verdict).toBe("UNKNOWN");
    expect(thrown.reasons[0]).toContain("401");

    const garbage = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "x",
      llm: async () => ({ ok: true, content: "我觉得可以" }),
    });
    expect(garbage.verdict).toBe("UNKNOWN");
  });

  it("喂给校验员的提示包含契约与用户原话，且 system 禁止作者自评放行", async () => {
    const seen: Array<{ role: string; content: string }> = [];
    await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "写一个 C++ 控制台贪吃蛇并编译",
      llm: async (messages) => {
        seen.push(...messages);
        return { ok: true, content: '{"verdict":"PASS","missing":[],"reasons":[]}' };
      },
    });
    expect(seen[0].role).toBe("system");
    expect(seen[0].content).toContain("独立验收员");
    expect(seen[0].content).toContain("不许因为作者声称");
    expect(seen[1].content).toContain("意图契约");
    expect(seen[1].content).toContain("撞墙或撞自身后结束");
  });
  it("校验员挂起 → 超时收敛 UNKNOWN（不冒充通过）", async () => {
    const r = await verifyDeliverable({
      contract,
      artifacts: goodSnap,
      userNeed: "x",
      timeoutMs: 30,
      llm: () => new Promise<{ ok: boolean; content: string }>(() => {}), // 永不 resolve
    });
    expect(r.verdict).toBe("UNKNOWN");
    expect(r.reasons[0]).toContain("超时");
  });
});

describe("shouldHaltVerification", () => {
  it("连续两次 FAIL 才熔断", () => {
    expect(VERIFY_FAIL_LIMIT).toBe(2);
    expect(shouldHaltVerification(["FAIL"])).toBe(false);
    expect(shouldHaltVerification(["PASS", "FAIL", "FAIL"])).toBe(true);
    expect(shouldHaltVerification(["FAIL", "PASS", "FAIL"])).toBe(false);
  });
});

describe("verifySummary", () => {
  it("三种结论文案不粉饰", () => {
    const pass = verifySummary({ verdict: "PASS", mechanical: { ok: true, failures: [], skipped: [] }, missing: [], reasons: [], usedLlm: true });
    expect(pass).toContain("验收通过");

    const fail = verifySummary({
      verdict: "FAIL",
      mechanical: { ok: false, failures: [], skipped: [] },
      missing: ["没有暂停"],
      reasons: ["玩法不完整"],
      usedLlm: false,
    });
    expect(fail).toContain("验收未通过");
    expect(fail).toContain("没有暂停");

    const unknown = verifySummary({ verdict: "UNKNOWN", mechanical: { ok: true, failures: [], skipped: [] }, missing: [], reasons: ["无校验员"], usedLlm: false });
    expect(unknown).toContain("未定论");
  });
});
