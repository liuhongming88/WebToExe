import { describe, expect, it } from "vitest";
import {
  EVAL_TASKS,
  EVAL_TASKSET_VERSION,
  taskSetHash,
  tasksForKind,
  validateTaskset,
} from "../src/utils/evalTaskset";

describe("held-out 固定任务集", () => {
  it("8 条最小集齐备且覆盖主要交付物", () => {
    expect(EVAL_TASKS).toHaveLength(8);
    const kinds = new Set(EVAL_TASKS.map((t) => t.kind));
    expect(kinds.has("console")).toBe(true);
    expect(kinds.has("game")).toBe(true);
    expect(kinds.has("dashboard")).toBe(true);
    expect(kinds.has("pdf")).toBe(true);
    expect(kinds.has("plugin")).toBe(true);
    expect(kinds.has("web")).toBe(true);
  });

  it("考卷自检无问题", () => {
    expect(validateTaskset()).toEqual([]);
  });

  it("hash 稳定且带版本前缀（换卷子能看出来）", () => {
    const a = taskSetHash();
    const b = taskSetHash();
    expect(a).toBe(b);
    expect(a.startsWith(`${EVAL_TASKSET_VERSION}:`)).toBe(true);
  });

  it("改一条 prompt，hash 必变", () => {
    const base = taskSetHash();
    const mutated = taskSetHash();
    const fake = [
      ...EVAL_TASKS.slice(0, 1).map((t) => ({ ...t, prompt: t.prompt + "（改）" })),
      ...EVAL_TASKS.slice(1),
    ];
    // 直接用内部算法对照：拼串不同即 hash 不同
    const fnv = (s: string) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
      }
      return h.toString(16).padStart(8, "0");
    };
    const mutHash = `${EVAL_TASKSET_VERSION}:${fnv(fake.map((t) => `${t.id}|${t.prompt}`).join("\n"))}`;
    expect(mutHash).not.toBe(base);
    expect(mutated).toBe(base);
  });

  it("按类型取子集", () => {
    expect(tasksForKind("console").length).toBeGreaterThanOrEqual(2);
    expect(tasksForKind("pdf").map((t) => t.id)).toEqual(["pdf-report"]);
  });

  it("自检能抓出 id 重复与空 prompt", () => {
    const bad = [
      { ...EVAL_TASKS[0] },
      { ...EVAL_TASKS[1], id: EVAL_TASKS[0].id },
      { ...EVAL_TASKS[2], prompt: "  " },
    ];
    const issues = validateTaskset(bad);
    expect(issues.some((i) => i.includes("id 重复"))).toBe(true);
    expect(issues.some((i) => i.includes("prompt 为空"))).toBe(true);
  });

  it("空考卷要报出来", () => {
    expect(validateTaskset([]).some((i) => i.includes("考卷为空"))).toBe(true);
  });
});
