// P0-3 命令面板：模糊匹配与开关状态。
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { fuzzyHighlight, fuzzyScore, searchHighlight, useCommandPaletteStore } from "../src/stores/commandPalette";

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

  it("fuzzyHighlight：路径命中片段可高亮且字符不丢失", () => {
    const segs = fuzzyHighlight("src/main.cpp", "smc");
    expect(segs.map((x) => x.text).join("")).toBe("src/main.cpp");
    expect(segs.filter((x) => x.hit).map((x) => x.text).join("")).toBe("smc");
    const segs2 = fuzzyHighlight("src/main.cpp", "main");
    expect(segs2.filter((x) => x.hit).map((x) => x.text).join("")).toBe("main");
    expect(fuzzyHighlight("a.cpp", "")[0]).toEqual({ text: "a.cpp", hit: false });
  });

  it("searchHighlight：普通子串 / 区分大小写 / 正则", () => {
    const plain = searchHighlight("Foo foo", "foo");
    expect(plain.filter((x) => x.hit).map((x) => x.text)).toEqual(["Foo", "foo"]);

    const cs = searchHighlight("Foo foo", "foo", { caseSensitive: true });
    expect(cs.filter((x) => x.hit).map((x) => x.text)).toEqual(["foo"]);

    const re = searchHighlight("a1 b22 c333", "\\d+", { regex: true });
    expect(re.filter((x) => x.hit).map((x) => x.text)).toEqual(["1", "22", "333"]);

    // 非法正则不抛错，返回整行不高亮
    expect(searchHighlight("abc", "(", { regex: true })).toEqual([{ text: "abc", hit: false }]);
  });
});
