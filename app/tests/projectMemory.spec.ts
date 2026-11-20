// 项目记忆：按项目根隔离的事实沉淀与注入（纯 store 单测，覆盖 key 隔离与去重）
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const STATE = vi.hoisted(() => ({
  prefs: [] as Array<{ key: string; value: string }>,
}));
const REMEMBER = vi.hoisted(() => vi.fn(async (k: string, v: string) => {
  STATE.prefs.push({ key: k, value: v });
}));
const LOAD = vi.hoisted(() =>
  vi.fn(async () => ({ env: [], prefs: STATE.prefs, fixes: [] })),
);

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    memoryLoad: LOAD,
    memoryRememberPref: REMEMBER,
    memoryRememberFix: vi.fn(),
    memoryRemovePref: vi.fn(),
    memoryRemoveFix: vi.fn(),
  },
}));

import { projectKeyOf, useMemoryStore } from "../src/stores/memory";

const ROOT_A = "D:/proj-alpha";
const ROOT_B = "D:/proj-beta";

describe("项目记忆 · key 隔离", () => {
  it("同一路径大小写/尾空格归一到同一 key，不同路径不同 key", () => {
    expect(projectKeyOf("D:/Foo")).toBe(projectKeyOf("d:/foo  "));
    expect(projectKeyOf("D:/Foo")).not.toBe(projectKeyOf("D:/Bar"));
  });
});

describe("项目记忆 · 注入与沉淀", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    REMEMBER.mockClear();
    STATE.prefs = [
      { key: "ui.theme", value: "dark" },
      { key: `proj.${projectKeyOf(ROOT_A)}.stack`, value: "cpp" },
      { key: `proj.${projectKeyOf(ROOT_A)}.entry`, value: "src/main.cpp" },
      { key: `proj.${projectKeyOf(ROOT_B)}.stack`, value: "python" },
    ];
    await useMemoryStore().load();
  });

  it("全局 promptBlock 不混入项目记忆（互不挤占预算）", () => {
    const block = useMemoryStore().promptBlock;
    expect(block).toContain("ui.theme");
    expect(block).not.toContain("proj.");
  });

  it("projectPromptBlock 只返回当前项目的事实", () => {
    const block = useMemoryStore().projectPromptBlock(ROOT_A);
    expect(block).toContain("【项目记忆");
    expect(block).toContain("技术栈：cpp");
    expect(block).toContain("入口文件：src/main.cpp");
    expect(block).not.toContain("python");
  });

  it("项目事实按固定顺序输出（技术栈 → 入口 → 产物 → 上次完成）", async () => {
    const m = useMemoryStore();
    await m.rememberProjectFacts(ROOT_A, { last: "上次需求已完成", artifact: "dist/app.exe" });
    const block = m.projectPromptBlock(ROOT_A);
    expect(block.indexOf("技术栈")).toBeLessThan(block.indexOf("入口文件"));
    expect(block.indexOf("入口文件")).toBeLessThan(block.indexOf("上次产物"));
    expect(block.indexOf("上次产物")).toBeLessThan(block.indexOf("上次完成"));
  });

  it("没有记忆的项目返回空串，不产生噪声", () => {
    const m = useMemoryStore();
    expect(m.projectPromptBlock("D:/NoSuchProject")).toBe("");
    expect(m.projectPromptBlock("")).toBe("");
    expect(m.projectPromptBlock(null)).toBe("");
  });

  it("换项目不会串味：B 项目拿不到 A 的技术栈", async () => {
    const m = useMemoryStore();
    const block = m.projectPromptBlock(ROOT_B);
    expect(block).toContain("python");
    expect(block).not.toContain("cpp");
    expect(block).not.toContain("src/main.cpp");
  });

  it("值无变化不重复落盘", async () => {
    const m = useMemoryStore();
    await m.rememberProjectFacts(ROOT_A, { stack: "cpp" });
    expect(REMEMBER).not.toHaveBeenCalled();
  });

  it("值变化才落盘，且 key 带项目前缀", async () => {
    const m = useMemoryStore();
    await m.rememberProjectFacts(ROOT_A, { artifact: "dist/app.exe" });
    expect(REMEMBER).toHaveBeenCalledWith(
      `proj.${projectKeyOf(ROOT_A)}.artifact`,
      "dist/app.exe",
    );
  });

  it("空项目根或空值不落盘", async () => {
    const m = useMemoryStore();
    await m.rememberProjectFacts("", { stack: "cpp" });
    await m.rememberProjectFacts(ROOT_A, { stack: "  " });
    expect(REMEMBER).not.toHaveBeenCalled();
  });

  it("projectFacts 返回当前项目的全部字段（供澄清复用）", () => {
    const facts = useMemoryStore().projectFacts(ROOT_A);
    expect(facts.stack).toBe("cpp");
    expect(facts.entry).toBe("src/main.cpp");
    expect(facts.stack).not.toBe("python"); // B 项目的值不会混进来
    expect(useMemoryStore().projectFacts("D:/NoSuchProject")).toEqual({});
  });

  it("落盘抛错不影响主流程", async () => {
    REMEMBER.mockRejectedValueOnce(new Error("disk full"));
    const m = useMemoryStore();
    await expect(m.rememberProjectFacts(ROOT_A, { note: "x" })).resolves.toBeUndefined();
  });
});
