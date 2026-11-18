import { describe, expect, it } from "vitest";
import {
  DEFAULT_TTL_MS,
  activeHolder,
  claimTask,
  claimsOf,
  collisionRate,
  isClaimActive,
  releaseClaim,
  renewClaim,
  pruneClaims,
} from "../src/utils/claims";
import { advanceCursor, checkFreshness, freshnessNotice } from "../src/utils/freshnessGate";
import { triageLine, triageMessage } from "../src/utils/triageGate";

const T0 = 1_700_000_000_000;

describe("claims · 原子认领", () => {
  it("第一人认领成功", () => {
    const r = claimTask([], "t1", "coder", T0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claim.agentId).toBe("coder");
  });

  it("第二人抢同一件活被拒，并告知持有人", () => {
    const first = claimTask([], "t1", "coder", T0);
    expect(first.ok).toBe(true);
    const second = claimTask(first.claims, "t1", "reviewer", T0 + 1000);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe("held_by_other");
      expect(second.holder).toBe("coder");
    }
  });

  it("不同任务可以并行认领（不是全局锁）", () => {
    const a = claimTask([], "t1", "coder", T0);
    const b = claimTask(a.claims, "t2", "reviewer", T0);
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.claims).toHaveLength(2);
  });

  it("过期后可被他人接手（员工卡死不会永久锁活）", () => {
    const first = claimTask([], "t1", "coder", T0);
    const later = T0 + DEFAULT_TTL_MS + 1000;
    const second = claimTask(first.claims, "t1", "reviewer", later);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.claim.agentId).toBe("reviewer");
  });

  it("同一人重复认领视为续期，不膨胀记录", () => {
    const first = claimTask([], "t1", "coder", T0);
    const again = claimTask(first.claims, "t1", "coder", T0 + 5000);
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.claims).toHaveLength(1);
      expect(again.claim.at).toBe(T0 + 5000);
    }
  });

  it("空参数被拒", () => {
    expect(claimTask([], "", "coder", T0).ok).toBe(false);
    expect(claimTask([], "t1", "  ", T0).ok).toBe(false);
  });

  it("续期：本人可以，他人不行", () => {
    const c = claimTask([], "t1", "coder", T0);
    expect(renewClaim(c.claims, "t1", "coder", T0 + 1000).ok).toBe(true);
    const other = renewClaim(c.claims, "t1", "reviewer", T0 + 1000);
    expect(other.ok).toBe(false);
    expect(other.reason).toContain("coder");
  });

  it("释放：本人可以，他人需 force", () => {
    const c = claimTask([], "t1", "coder", T0);
    expect(releaseClaim(c.claims, "t1", "coder", { now: T0 }).ok).toBe(true);
    const deny = releaseClaim(c.claims, "t1", "reviewer", { now: T0 });
    expect(deny.ok).toBe(false);
    expect(releaseClaim(c.claims, "t1", "reviewer", { now: T0, force: true }).ok).toBe(true);
  });

  it("pruneClaims 只留有效项；claimsOf 只看本人手上的活", () => {
    const c1 = { taskId: "old", agentId: "coder", at: T0 - DEFAULT_TTL_MS - 1, ttlMs: DEFAULT_TTL_MS };
    const c2 = { taskId: "now", agentId: "coder", at: T0, ttlMs: DEFAULT_TTL_MS };
    expect(pruneClaims([c1, c2], T0)).toHaveLength(1);
    expect(claimsOf([c1, c2], "coder", T0).map((c) => c.taskId)).toEqual(["now"]);
    expect(isClaimActive(c1, T0)).toBe(false);
    expect(activeHolder([c1, c2], "old", T0)).toBeNull();
  });

  it("冲突率可统计（用于发现任务切分不合理）", () => {
    expect(collisionRate(8, 2)).toBe(20);
    expect(collisionRate(0, 0)).toBe(0);
  });
});

describe("freshnessGate · 上下文新鲜度", () => {
  it("从没读过 → 强制刷新", () => {
    const r = checkFreshness(null, 10);
    expect(r.action).toBe("force_refresh");
    expect(r.fresh).toBe(false);
  });

  it("完全同步 → 直接干", () => {
    const r = checkFreshness({ seq: 10, at: T0 }, 10);
    expect(r.action).toBe("proceed");
    expect(r.fresh).toBe(true);
  });

  it("落后在容差内 → 先刷新再干", () => {
    const r = checkFreshness({ seq: 8, at: T0 }, 10, 2);
    expect(r.action).toBe("refresh_first");
    expect(r.behind).toBe(2);
  });

  it("落后超过容差 → 强制刷新", () => {
    const r = checkFreshness({ seq: 3, at: T0 }, 10, 2);
    expect(r.action).toBe("force_refresh");
    expect(r.behind).toBe(7);
  });

  it("游标乱序不回退", () => {
    const a = advanceCursor(null, 5, T0);
    const b = advanceCursor(a, 3, T0 + 1);
    expect(b.seq).toBe(5);
  });

  it("提醒文案：proceed 不产生噪声", () => {
    expect(freshnessNotice(checkFreshness({ seq: 5, at: T0 }, 5))).toBe("");
    expect(freshnessNotice(checkFreshness(null, 5))).toContain("必须");
  });
});

describe("triageGate · 廉价分流", () => {
  it("@ 点名必唤醒", () => {
    const r = triageMessage({ text: "@Coder", mentioned: true });
    expect(r.actionable).toBe(true);
  });

  it("执行类动词唤醒", () => {
    expect(triageMessage({ text: "帮我写一个贪吃蛇" }).actionable).toBe(true);
    expect(triageMessage({ text: "把首页改一下配色" }).actionable).toBe(true);
  });

  it("纯客套不唤醒", () => {
    for (const t of ["好的", "谢谢", "收到", "👍", "ok"]) {
      expect(triageMessage({ text: t }).actionable).toBe(false);
    }
  });

  it("重复投喂不唤醒（但 @ 点名时仍然唤醒）", () => {
    const text = "帮我做一个销售数据大屏看板";
    expect(triageMessage({ text, lastText: text }).actionable).toBe(false);
    expect(triageMessage({ text, lastText: text, mentioned: true }).actionable).toBe(true);
  });

  it("空消息不唤醒", () => {
    expect(triageMessage({ text: "" }).actionable).toBe(false);
  });

  it("手上有活时提高唤醒优先级", () => {
    const low = triageMessage({ text: "看看这个", hasPendingTask: false });
    const high = triageMessage({ text: "看看这个", hasPendingTask: true });
    expect(high.score).toBeGreaterThan(low.score);
    expect(high.actionable).toBe(true);
  });

  it("日志行可读", () => {
    expect(triageLine(triageMessage({ text: "好的" }))).toContain("跳过");
    expect(triageLine(triageMessage({ text: "帮我写个脚本" }))).toContain("唤醒");
  });
});
