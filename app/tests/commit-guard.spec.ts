// 多会话并发提交守卫：纯逻辑判定（阈值 / 跨会话 / 未声明）
import { describe, expect, it } from "vitest";
import {
  GUARD_LIMITS,
  collectForeignFiles,
  evaluateCommit,
} from "../scripts/commit-guard-lib.mjs";

describe("evaluateCommit · 多会话提交守卫", () => {
  it("没有暂存文件 → 直接放行（不阻断空提交检查）", () => {
    const v = evaluateCommit({ stagedFiles: [] });
    expect(v.level).toBe("ok");
    expect(v.reasons[0]).toContain("没有暂存文件");
  });

  it("小范围显式提交 → ok", () => {
    const v = evaluateCommit({
      stagedFiles: ["app/src/a.ts", "app/tests/a.spec.ts"],
      stagedLines: 120,
      myFiles: ["app/src/a.ts", "app/tests/a.spec.ts"],
    });
    expect(v.level).toBe("ok");
  });

  it("文件数超阈值 → block，提示疑似整目录提交", () => {
    const files = Array.from({ length: GUARD_LIMITS.maxFiles + 1 }, (_, i) => `f${i}.ts`);
    const v = evaluateCommit({ stagedFiles: files, stagedLines: 500 });
    expect(v.level).toBe("block");
    expect(v.reasons.join()).toContain("疑似整目录提交");
  });

  it("行数超阈值同样 block；--allow-large 放行但保留提示", () => {
    const v = evaluateCommit({ stagedFiles: ["a.ts"], stagedLines: GUARD_LIMITS.maxLines + 1 });
    expect(v.level).toBe("block");
    const allowed = evaluateCommit({
      stagedFiles: ["a.ts"],
      stagedLines: GUARD_LIMITS.maxLines + 1,
      allowLarge: true,
    });
    expect(allowed.level).toBe("ok");
    expect(allowed.reasons.join()).toContain("--allow-large");
  });

  it("别的会话声明在途的文件被暂存 → 一律 block（--allow-large 也不能放行）", () => {
    const v = evaluateCommit({
      stagedFiles: ["a.ts", "b.ts"],
      stagedLines: 10,
      foreignFiles: ["b.ts"],
      allowLarge: true,
    });
    expect(v.level).toBe("block");
    expect(v.reasons.join()).toContain("禁止提交");
  });

  it("声明外文件 → warn（提醒可能是别人的改动），--allow-unclaimed 静默", () => {
    const v = evaluateCommit({
      stagedFiles: ["a.ts", "c.ts"],
      myFiles: ["a.ts"],
    });
    expect(v.level).toBe("warn");
    expect(v.unclaimed).toEqual(["c.ts"]);
    const ok = evaluateCommit({
      stagedFiles: ["a.ts", "c.ts"],
      myFiles: ["a.ts"],
      allowUnclaimed: true,
    });
    expect(ok.level).toBe("ok");
  });
});

describe("collectForeignFiles", () => {
  const claims = {
    s1: { files: ["a.ts", "b.ts"] },
    s2: { files: ["b.ts", "c.ts"] },
  };

  it("只挑出被其他会话声明、且本次也暂存的文件", () => {
    expect(collectForeignFiles(["a.ts", "c.ts", "d.ts"], claims, "s1").sort()).toEqual(["c.ts"]);
  });

  it("两个会话都改同一文件 → 仍算冲突（内容里必然混着别人的改动）", () => {
    expect(collectForeignFiles(["b.ts"], claims, "s1")).toEqual(["b.ts"]);
  });

  it("没有声明表或没有交集 → 空数组", () => {
    expect(collectForeignFiles(["x.ts"], {}, "s1")).toEqual([]);
    expect(collectForeignFiles(["x.ts"], claims, "s1")).toEqual([]);
  });
});
