// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useTeamWorkStore } from "../src/stores/teamWork";

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

describe("teamWork · 派活与认领", () => {
  it("派活成功后出现在看板上", () => {
    const s = useTeamWorkStore();
    expect(s.assign("需求分析师", "T-1", "拆解贪吃蛇需求").ok).toBe(true);
    expect(s.board).toHaveLength(1);
    expect(s.board[0].agent).toBe("需求分析师");
    expect(s.board[0].items[0].text).toContain("贪吃蛇");
  });

  it("同一件活派给第二人被拒，并指出负责人", () => {
    const s = useTeamWorkStore();
    s.assign("程序员", "T-1", "写贪吃蛇");
    const second = s.assign("质检部长", "T-1", "验收贪吃蛇");
    expect(second.ok).toBe(false);
    expect(second.holder).toBe("程序员");
    expect(second.reason).toContain("程序员");
    expect(s.collisions).toBe(1);
  });

  it("不同任务可同时派给不同员工（真正的并行在办）", () => {
    const s = useTeamWorkStore();
    s.assign("程序员", "T-1", "写贪吃蛇");
    s.assign("设计师", "T-2", "做大屏视觉");
    expect(s.board.map((b) => b.agent).sort()).toEqual(["程序员", "设计师"].sort());
  });

  it("释放后可再派给他人", () => {
    const s = useTeamWorkStore();
    s.assign("程序员", "T-1", "写贪吃蛇");
    expect(s.release("T-1", "质检部长")).toBe(false); // 非本人不能释放
    expect(s.release("T-1", "程序员")).toBe(true);
    expect(s.assign("质检部长", "T-1", "验收贪吃蛇").ok).toBe(true);
  });

  it("完成即释放", () => {
    const s = useTeamWorkStore();
    s.assign("程序员", "T-1", "写贪吃蛇");
    s.complete("T-1", "程序员");
    expect(s.board).toHaveLength(0);
  });

  it("空参数不落库", () => {
    const s = useTeamWorkStore();
    expect(s.assign("", "T-1", "x").ok).toBe(false);
    expect(s.assign("程序员", "  ", "x").ok).toBe(false);
    expect(s.board).toHaveLength(0);
  });

  it("持久化：重新开 store 仍能看到在办", () => {
    const s = useTeamWorkStore();
    s.assign("程序员", "T-1", "写贪吃蛇");
    s.persist();
    setActivePinia(createPinia());
    const s2 = useTeamWorkStore();
    expect(s2.board).toHaveLength(1);
    expect(s2.board[0].items[0].text).toBe("写贪吃蛇");
  });

  it("过期认领被 prune 清掉，不会永久锁活", () => {
    const s = useTeamWorkStore();
    s.claims = [{ taskId: "T-old", agentId: "程序员", at: Date.now() - 40 * 60 * 1000, ttlMs: 30 * 60 * 1000 }];
    expect(s.prune()).toBe(1);
    expect(s.assign("质检部长", "T-old", "接手").ok).toBe(true);
  });
});
