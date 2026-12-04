// @vitest-environment jsdom
// 开发者模式「全新产物」判别 + 品牌名回归测试。
//
// 用户 2026-12-04 真机：项目里是上一个 HTML 游戏，让做「内存查看器」时，
// 模型先 read_file 旧游戏源码、再写「工程里只有旧游戏」——被用户看到
// 「去分析前面生成的游戏」。本测试守住新判别逻辑：
//   1. 全新产物（点名新产物名 / 语言与旧产物不同）必须另开独立项目，不再复用旧项目根；
//   2. 修改 / 指代（这个 / 上面 / 再改）→ 复用当前项目；
//   3. 品牌名必须是 WebToExeLhm Agent，不能是 WebToExe Agent。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  freshProductBlock,
  inferProjectLanguage,
  isNewProductTurn,
} from "../src/stores/devmodePure";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("inferProjectLanguage", () => {
  it("按源码后缀推断主体语言", () => {
    expect(inferProjectLanguage(["src/index.html", "assets/a.css"])).toBe("html");
    expect(inferProjectLanguage(["src/main.cpp", "icon.rc"])).toBe("cpp");
    expect(inferProjectLanguage(["app.py"])).toBe("python");
    expect(inferProjectLanguage([])).toBe("");
    expect(inferProjectLanguage(null)).toBe("");
  });
});

describe("isNewProductTurn · 全新产物判别", () => {
  const base = {
    modifying: false,
    hasTarget: false,
    projectHasFiles: true,
    requestLang: "cpp",
    projectLang: "html",
  };

  it("语言不同（游戏 html → 内存查看器 cpp）且项目有旧产物 → 全新产物", () => {
    // 用户原话：给我做一个 Windows 桌面小程序：内存查看器，一个完整的 exe
    expect(
      isNewProductTurn("给我做一个 Windows 桌面小程序：内存查看器，一个完整的 exe", base),
    ).toBe(true);
    expect(isNewProductTurn("生成一个win桌面小程序，内存查看器", base)).toBe(true);
  });

  it("本轮点名了产物名 → 全新产物（无论语言是否相同）", () => {
    expect(isNewProductTurn("用 g++ 编译出 snake.exe", { ...base, projectLang: "html" })).toBe(true);
    expect(isNewProductTurn("帮我做一个贪吃蛇游戏", { ...base, requestLang: "html", projectLang: "html" })).toBe(true);
  });

  it("修改意图 / 指代当前产物 → 复用当前项目，不另开", () => {
    expect(isNewProductTurn("给这个游戏加个暂停按钮", { ...base, modifying: true })).toBe(false);
    expect(isNewProductTurn("把上面那个再改大一点", base)).toBe(false);
  });

  it("项目无旧产物（空项目）→ 不判全新（就在本项目做）", () => {
    expect(isNewProductTurn("生成一个win桌面小程序，内存查看器", { ...base, projectHasFiles: false })).toBe(false);
  });

  it("同语言且未点名产物 → 保守复用（可能是在旧产物上加功能）", () => {
    expect(isNewProductTurn("做一个暂停功能", { ...base, requestLang: "html", projectLang: "html" })).toBe(false);
  });

  it("语言未知 → 保守复用当前项目", () => {
    expect(isNewProductTurn("生成一个win桌面小程序，内存查看器", { ...base, projectLang: "" })).toBe(false);
  });
});

describe("freshProductBlock · 护栏块", () => {
  it("明确要求不分析旧产物", () => {
    const block = freshProductBlock("内存查看器");
    expect(block).toContain("全新产物");
    expect(block).toContain("内存查看器");
    expect(block).toContain("不要分析");
  });
});

describe("品牌名回归 · WebToExeLhm Agent", () => {
  it("DevTerminal 标题不带 WebToExe Agent 旧名", () => {
    const src = read("../src/components/dev/DevTerminal.vue");
    expect(src).toContain("WebToExeLhm Agent");
    expect(src).not.toContain("WebToExe Agent");
  });
  it("DevTimeline 消息名不带 WebToExe Agent 旧名", () => {
    const src = read("../src/components/dev/DevTimeline.vue");
    expect(src).toContain("WebToExeLhm Agent");
    expect(src).not.toContain("WebToExe Agent");
  });
});
