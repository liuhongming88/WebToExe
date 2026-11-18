// V8.3 融入③：tdd pre-agreed seams 前置确认
import { describe, expect, it } from "vitest";
import {
  extractSeam,
  needsSeamConfirm,
  seamConfirmPrompt,
} from "../src/utils/seamGate";

describe("seamGate · 提取改动接缝", () => {
  it("补丁块：抽目标路径 + 变更块数", () => {
    const note = extractSeam("apply_patch", {
      path: "src/stores\\agent.ts",
      patch: "<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE",
    });
    expect(note.targets).toEqual(["src/stores/agent.ts"]); // 反斜杠归一化
    expect(note.changeCount).toBe(2);
    expect(note.label).toContain("打补丁");
    expect(note.label).toContain("2 处改动");
  });

  it("整文件写入：verb 正确、无补丁块", () => {
    const note = extractSeam("write_file", { path: "src/main.py", code: "print(1)" });
    expect(note.label).toContain("写入文件");
    expect(note.changeCount).toBe(0);
  });

  it("源码自举：label 标注平台自身源码", () => {
    const note = extractSeam("apply_self_patch", { path: "app/src-tauri/src/memory.rs", patch: "x" });
    expect(note.label).toContain("平台自身源码");
  });

  it("数组路径去重 + 未标路径兜底", () => {
    const note = extractSeam("move_file", { paths: ["a", "a", "b", ""] });
    expect(note.targets).toEqual(["a", "b"]);
    expect(extractSeam("delete_entry", {}).label).toContain("未标明路径");
  });
});

describe("seamGate · 确认触发策略", () => {
  it("auto 模式下带 requiresSeam 的工具提升为需确认", () => {
    expect(needsSeamConfirm(true, "auto")).toBe(true);
    expect(needsSeamConfirm(false, "auto")).toBe(false);
  });

  it("full 完全授权 / manual 既有 gate 处理，seam 不额外触发", () => {
    expect(needsSeamConfirm(true, "full")).toBe(false);
    expect(needsSeamConfirm(true, "manual")).toBe(false);
  });

  it("确认提示文案包含接缝", () => {
    const note = extractSeam("write_file", { path: "src/main.cpp" });
    expect(seamConfirmPrompt(note)).toMatch(/执行前请确认改动接缝/);
    expect(seamConfirmPrompt(note)).toContain("src/main.cpp");
  });
});
