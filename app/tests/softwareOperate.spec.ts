// softwareOperate.spec.ts —— 已装软件勾选（software_list / softwareOperateBlock）单测
import { describe, it, expect } from "vitest";
import { softwareOperateBlock, DESKTOP_OPERATE_TOOLS } from "../src/stores/devmodePure";

describe("softwareOperateBlock（已勾选可操作软件提示块）", () => {
  it("空勾选 → 返回空串（桌面链按通用规则，不限定软件）", () => {
    expect(softwareOperateBlock([])).toBe("");
    expect(softwareOperateBlock(["  "])).toBe("");
    expect(softwareOperateBlock([])).toBe("");
  });

  it("有勾选 → 生成清单块，含软件名与「只操作这些」约束", () => {
    const block = softwareOperateBlock(["CorelDRAW Graphics Suite", "Adobe Photoshop 2026"]);
    expect(block).toContain("CorelDRAW Graphics Suite");
    expect(block).toContain("Adobe Photoshop 2026");
    expect(block).toContain("只操作这些");
    expect(block).toContain("software_find");
    expect(block).toContain("software_list");
  });

  it("超过 20 个 → 截断显示 + 等 N 个", () => {
    const many = Array.from({ length: 25 }, (_, i) => `软件${i}`);
    const block = softwareOperateBlock(many);
    expect(block).toContain("等 25 个");
    expect(block).toContain("软件0");
    expect(block).toContain("软件19");
    expect(block).not.toContain("软件24");
  });

  it("去空白/过滤空名", () => {
    const block = softwareOperateBlock(["  CorelDRAW  ", "", "  "]);
    expect(block).toContain("CorelDRAW");
    expect(block).not.toContain("undefined");
  });
});

describe("DESKTOP_OPERATE_TOOLS 白名单（桌面操作链）", () => {
  it("包含 software_list（一键列出已装软件）", () => {
    expect(DESKTOP_OPERATE_TOOLS).toContain("software_list");
    expect(DESKTOP_OPERATE_TOOLS).toContain("software_find");
  });

  it("包含 scavenge_skill / dsh_market_search（搜 GitHub/DSH 装软件特定增强）", () => {
    expect(DESKTOP_OPERATE_TOOLS).toContain("scavenge_skill");
    expect(DESKTOP_OPERATE_TOOLS).toContain("dsh_market_search");
  });

  it("红线：不含 write_text / shell_exec（禁脚本代做）", () => {
    expect(DESKTOP_OPERATE_TOOLS).not.toContain("write_text");
    expect(DESKTOP_OPERATE_TOOLS).not.toContain("shell_exec");
    expect(DESKTOP_OPERATE_TOOLS).not.toContain("write_file");
  });
});
