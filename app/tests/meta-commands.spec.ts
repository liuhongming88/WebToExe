// 元命令自动触发（find-skills / grill-me）识别契约：纯函数，零 token。
import { describe, expect, it } from "vitest";
import { detectMetaCommand, META_COMMAND_LABEL } from "../src/utils/metaCommands";

describe("detectMetaCommand · 拷问澄清（grill-me）", () => {
  it("中文「拷问我」命中", () => {
    const r = detectMetaCommand("拷问我");
    expect(r?.kind).toBe("grill-me");
    expect(r?.matched).toContain("拷问我");
  });

  it("「帮我理清楚需求」命中", () => {
    expect(detectMetaCommand("帮我理清楚需求")?.kind).toBe("grill-me");
  });

  it("英文 grill me 命中（含大小写/连字符）", () => {
    expect(detectMetaCommand("grill me")?.kind).toBe("grill-me");
    expect(detectMetaCommand("Grill-Me")?.kind).toBe("grill-me");
  });

  it("带真实需求仍命中，关键词为空（走澄清而非技能搜索）", () => {
    const r = detectMetaCommand("拷问我一下，我想做个桌面工具");
    expect(r?.kind).toBe("grill-me");
    expect(r?.keyword).toBe("");
  });

  it("普通需求不误伤", () => {
    expect(detectMetaCommand("帮我做个计算器")).toBeNull();
    expect(detectMetaCommand("分析一下这个需求")).toBeNull();
  });
});

describe("detectMetaCommand · 技能发现（find-skill）", () => {
  it("「帮我找个打地鼠技能」提取关键词", () => {
    const r = detectMetaCommand("帮我找个打地鼠技能");
    expect(r?.kind).toBe("find-skill");
    expect(r?.keyword).toBe("打地鼠");
  });

  it("「搜一个二维码插件」提取关键词", () => {
    const r = detectMetaCommand("搜一个二维码插件");
    expect(r?.kind).toBe("find-skill");
    expect(r?.keyword).toBe("二维码");
  });

  it("英文 skill / plugin 同样命中", () => {
    expect(detectMetaCommand("find me a markdown skill")?.keyword).toBe("markdown");
    expect(detectMetaCommand("搜一个 OCR plugin")?.keyword).toBe("OCR");
  });

  it("反向句式「有没有 XX 技能」命中", () => {
    const r = detectMetaCommand("有没有截图技能");
    expect(r?.kind).toBe("find-skill");
    expect(r?.keyword).toBe("截图");
  });

  it("仅量词无真实关键词 → 不触发（避免空搜索）", () => {
    expect(detectMetaCommand("帮我找个技能")).toBeNull();
    expect(detectMetaCommand("搜个插件")).toBeNull();
  });

  it("正常做软件的需求不误伤", () => {
    expect(detectMetaCommand("做个带技能管理功能的软件")).toBeNull();
    expect(detectMetaCommand("写一个插件系统")).toBeNull();
  });

  it("拷问优先于技能发现", () => {
    const r = detectMetaCommand("帮我找个技能，然后拷问我");
    expect(r?.kind).toBe("grill-me");
  });
});

describe("META_COMMAND_LABEL", () => {
  it("两类都有中文标签", () => {
    expect(META_COMMAND_LABEL["find-skill"]).toBe("技能发现");
    expect(META_COMMAND_LABEL["grill-me"]).toBe("拷问澄清");
  });
});
