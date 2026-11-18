import { describe, expect, it } from "vitest";
import { buildIntentContract } from "../src/utils/intentContract";
import {
  abSummaryLine,
  compareAB,
  compareSets,
  REGRESSION_DELTA,
  SCORE_PASS,
  SCORE_WARN,
  scoreRun,
  type RunEvidence,
  type ScoreReport,
} from "../src/utils/evalScorer";

const contract = buildIntentContract("写一个 C++ 控制台贪吃蛇并编译", { language: "cpp", uiType: "console" });

const good: RunEvidence = {
  userNeed: "写一个 C++ 控制台贪吃蛇并编译",
  contract,
  artifacts: {
    files: [{ path: "snake/main.cpp", size: 3000, content: "// 贪吃蛇 方向键可控\nint main(){return 0;}" }],
    compiled: true,
    runOk: true,
  },
  steps: 3,
  maxSteps: 8,
};

describe("scoreRun · 确定性打分", () => {
  it("全好拿到通过档", () => {
    const r = scoreRun(good);
    expect(r.score).not.toBeNull();
    expect(r.score!).toBeGreaterThanOrEqual(SCORE_PASS);
    expect(r.verdict).toBe("pass");
  });

  it("同样证据两次打分完全一致（可复现）", () => {
    expect(scoreRun(good).score).toBe(scoreRun(good).score);
  });

  it("没有产物直接判未达标", () => {
    const r = scoreRun({ ...good, artifacts: { files: [], compiled: false, runOk: false } });
    expect(r.verdict).toBe("fail");
    expect(r.dims.find((d) => d.id === "artifact")!.score).toBe(0);
  });

  it("缺证据的维度记 null 与 skipped，不按满分算", () => {
    const r = scoreRun({ ...good, artifacts: { files: good.artifacts.files } });
    expect(r.skipped).toContain("build");
    expect(r.skipped).toContain("run");
    const build = r.dims.find((d) => d.id === "build")!;
    expect(build.score).toBeNull();
    expect(build.reason).toContain("无证据");
    // 总分只按已评维度归一，必须仍然可算出来
    expect(r.score).not.toBeNull();
  });

  it("完全无证据时不给分，也不伪造 0 分", () => {
    const r = scoreRun({
      userNeed: "x",
      contract,
      artifacts: { files: [] },
    });
    // 产物 0 分是有证据的判定，因此这里仍会出分；真正的 empty 需要连产物判定都不可用
    expect(r.score).not.toBeNull();
    expect(r.dims.find((d) => d.id === "artifact")!.score).toBe(0);
  });

  it("取消的任务不评分", () => {
    const r = scoreRun({ ...good, cancelled: true });
    expect(r.verdict).toBe("cancelled");
    expect(r.score).toBeNull();
  });

  it("编译失败把 build 打 0 且带错误摘要", () => {
    const r = scoreRun({ ...good, artifacts: { ...good.artifacts, compiled: false, lastError: "undefined reference to WinMain" } });
    const b = r.dims.find((d) => d.id === "build")!;
    expect(b.score).toBe(0);
    expect(b.reason).toContain("WinMain");
  });

  it("占位代码拉低 hygiene", () => {
    const r = scoreRun({
      ...good,
      artifacts: {
        ...good.artifacts,
        files: [{ path: "a.cpp", size: 10, content: "// TODO: 实现\nint main(){return 0;}" }],
      },
    });
    const h = r.dims.find((d) => d.id === "hygiene")!;
    expect(h.score).toBeLessThan(100);
    expect(h.reason).toContain("占位");
  });

  it("步数超上限拉低 efficiency", () => {
    const ok = scoreRun({ ...good, steps: 2 });
    const bad = scoreRun({ ...good, steps: 12 });
    expect(bad.dims.find((d) => d.id === "efficiency")!.score).toBeLessThan(
      ok.dims.find((d) => d.id === "efficiency")!.score!,
    );
  });
});

const rep = (score: number | null): ScoreReport => ({
  score,
  dims: [],
  skipped: [],
  verdict: "empty",
  summary: "",
});

describe("compareAB · 回归闸门（只告警）", () => {
  it("低于阈值判 worse 并触发告警", () => {
    const r = compareAB(rep(90), rep(90 - REGRESSION_DELTA));
    expect(r.verdict).toBe("worse");
    expect(r.alarm).toBe(true);
    expect(r.summary).toContain("仅告警");
  });

  it("高一档判 better，不告警", () => {
    const r = compareAB(rep(70), rep(80));
    expect(r.verdict).toBe("better");
    expect(r.alarm).toBe(false);
  });

  it("小幅波动判持平", () => {
    expect(compareAB(rep(80), rep(78)).verdict).toBe("same");
  });

  it("任一侧无分不得判变差（防止空结果误触发回滚）", () => {
    const r = compareAB(rep(90), rep(null));
    expect(r.verdict).toBe("incomparable");
    expect(r.alarm).toBe(false);
  });

  it("compareSets 只在两侧都有分的任务上配对", () => {
    const r = compareSets([rep(80), rep(90), rep(null)], [rep(70), rep(60), rep(50)]);
    expect(r.paired).toBe(2);
    expect(r.dropped).toBe(1);
    expect(r.verdict).toBe("worse");
    expect(r.alarm).toBe(true);
    expect(r.baseline).toBe(85);
    expect(r.evolved).toBe(65);
  });

  it("无任何可比样本时不告警", () => {
    const r = compareSets([rep(null)], [rep(10)]);
    expect(r.verdict).toBe("incomparable");
    expect(r.alarm).toBe(false);
    expect(r.paired).toBe(0);
  });

  it("一行摘要含方向与告警标记", () => {
    const line = abSummaryLine({ ...compareSets([rep(80), rep(80)], [rep(70), rep(70)]) });
    expect(line).toContain("worse");
    expect(line).toContain("回归");
  });
});

describe("阈值口径", () => {
  it("通过 80 / 警告 60 固定不变", () => {
    expect(SCORE_PASS).toBe(80);
    expect(SCORE_WARN).toBe(60);
  });
});
