// V8.1 纯代码技能接入（刘总评估定稿）：CSS/GSAP/SVG 三个技能必须被识别为 HTML
// 并走 web_exe 套壳出 EXE——严禁被误判成 cpp（会触发 MinGW 下载与 g++ 打包必败）。
import { describe, expect, it } from "vitest";
import { skillLanguageOf, uiTypeFromSkill, deliverableOf } from "../src/stores/requirement";

describe("纯代码技能语言识别（css_animation / gsap_explainer / svg_anatomy）", () => {
  it("三个新技能都识别为 html（web_exe 通道）", () => {
    expect(skillLanguageOf("css_animation")).toBe("html");
    expect(skillLanguageOf("gsap_explainer")).toBe("html");
    expect(skillLanguageOf("svg_anatomy")).toBe("html");
  });

  it("交付形态为 web（桌面动画演示），不是 console/gui", () => {
    expect(uiTypeFromSkill("css_animation")).toBe("web");
    expect(uiTypeFromSkill("gsap_explainer")).toBe("web");
    expect(uiTypeFromSkill("svg_anatomy")).toBe("web");
  });

  it("交付说明明确标注 Windows 桌面 Web 动画演示（.exe）", () => {
    expect(deliverableOf("html", false, "css_animation")).toContain(".exe");
    expect(deliverableOf("html", false, "gsap_explainer")).toContain("动画演示");
    expect(deliverableOf("html", false, "svg_anatomy")).toContain(".exe");
  });

  it("既有技能回归：mobile/bigdata/kid 仍为 html，cpp 系列仍为 cpp", () => {
    expect(skillLanguageOf("mobile_web")).toBe("html");
    expect(skillLanguageOf("bigdata_dashboard")).toBe("html");
    expect(skillLanguageOf("kid_game_ui")).toBe("html");
    expect(skillLanguageOf("cpp_gui")).toBe("cpp");
    expect(skillLanguageOf("cpp_qt")).toBe("cpp");
  });
});
