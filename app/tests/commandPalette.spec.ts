// P0-3 命令面板：模糊匹配与开关状态。
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { fuzzyScore, useCommandPaletteStore } from "../src/stores/commandPalette";

describe("commandPalette · P0-3 命令面板", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("fuzzyScore：子序列命中、文件名加权、空查询与不命中", () => {
    expect(fuzzyScore("src/main.cpp", "")).toBe(0);
    expect(fuzzyScore("src/main.cpp", "zzz")).toBe(-1);
    expect(fuzzyScore("src/main.cpp", "smc")).toBeGreaterThan(0);
    // 文件名命中（main）应优于散落命中
    expect(fuzzyScore("src/main.cpp", "main")).toBeGreaterThan(fuzzyScore("src/main.cpp", "smp"));
  });

  it("store：show/hide 与模式切换", () => {
    const s = useCommandPaletteStore();
    expect(s.open).toBe(false);
    s.show("search");
    expect(s.open).toBe(true);
    expect(s.mode).toBe("search");
    s.show("commands");
    expect(s.mode).toBe("commands");
    s.hide();
    expect(s.open).toBe(false);
  });
});
