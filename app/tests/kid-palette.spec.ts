// 儿童主题调色盘：色号合法性 / 唯一性 / 品牌 8 组是否都在
import { describe, expect, it } from "vitest";
import { KID_PALETTE, KID_DEFAULT_COLOR, normalizeHex } from "../src/stores/kidmode";

describe("KID_PALETTE", () => {
  it("每个色号都是合法 6 位 hex（脏数据会让调色盘画出透明块）", () => {
    for (const p of KID_PALETTE) {
      expect(p.color, `${p.name} 色号非法：${p.color}`).toMatch(/^#[0-9A-F]{6}$/);
      expect(normalizeHex(p.color)).toBe(p.color);
    }
  });

  it("名字与色号都不重复（重复会让 React/Vue key 冲突、点一个亮两个）", () => {
    expect(new Set(KID_PALETTE.map((p) => p.name)).size).toBe(KID_PALETTE.length);
    expect(new Set(KID_PALETTE.map((p) => p.color)).size).toBe(KID_PALETTE.length);
  });

  it("默认色在盘里（用户清掉本地缓存后还能找回原色）", () => {
    expect(KID_PALETTE.some((p) => p.color === KID_DEFAULT_COLOR)).toBe(true);
  });

  it("8 组品牌自然色齐全，且带寓意", () => {
    const brand = ["瓜绿", "萝卜橙", "茄紫", "椒红", "青梨", "天蓝", "麦黄", "大地棕"];
    for (const name of brand) {
      const hit = KID_PALETTE.find((p) => p.name === name);
      expect(hit, `缺少品牌色 ${name}`).toBeTruthy();
      expect(hit!.hint && hit!.hint.length > 0, `${name} 缺寓意`).toBe(true);
    }
    expect(KID_PALETTE.length).toBeGreaterThanOrEqual(13);
  });

  it("椒红不落回笔误的近黑色 #320000", () => {
    const red = KID_PALETTE.find((p) => p.name === "椒红")!;
    expect(red.color).not.toBe("#320000");
    // 红色系自检：R 明显高于 G/B
    const r = parseInt(red.color.slice(1, 3), 16);
    const g = parseInt(red.color.slice(3, 5), 16);
    expect(r).toBeGreaterThan(g + 60);
  });
});
