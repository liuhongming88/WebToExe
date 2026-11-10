import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  DESIGN_TOKEN_PRESETS,
  currentDesignTokenBlock,
  currentDesignTokenId,
  type DesignTokenId,
} from "../src/stores/designTokens";
import { useKidmodeStore } from "../src/stores/kidmode";
import { useDevmodeStore } from "../src/stores/devmode";

beforeEach(() => setActivePinia(createPinia()));

describe("M3-3 design tokens 预设", () => {
  it("三套预设齐全，且每套含「界面设计基调」块与中文名", () => {
    const ids = Object.keys(DESIGN_TOKEN_PRESETS).sort();
    expect(ids).toEqual(["dashboard", "kid", "minimal"]);
    for (const id of ids as DesignTokenId[]) {
      const p = DESIGN_TOKEN_PRESETS[id];
      expect(p.block).toContain("【界面设计基调");
      expect(p.block.length).toBeGreaterThan(40);
      expect(p.name.length).toBeGreaterThan(0);
    }
  });

  it("默认（专业/普通，非 kid/dev）映射仪表盘（数据密集型控制台）", () => {
    expect(currentDesignTokenId()).toBe("dashboard");
    expect(currentDesignTokenBlock()).toContain("仪表盘");
  });

  it("开发者模式映射极简（代码优先）", () => {
    useDevmodeStore().enabled = true;
    expect(currentDesignTokenId()).toBe("minimal");
    expect(currentDesignTokenBlock()).toContain("极简");
  });

  it("儿童模式映射儿童（马卡龙+超大圆角），优先级高于其他模式", () => {
    const kid = useKidmodeStore();
    const dev = useDevmodeStore();
    kid.enabled = true;
    dev.enabled = true; // 同时开启时儿童优先（覆盖一切）
    expect(currentDesignTokenId()).toBe("kid");
    expect(currentDesignTokenBlock()).toContain("儿童");
  });

  it("儿童预设含马卡龙色系与超大圆角，极简预设含现代极简色", () => {
    expect(DESIGN_TOKEN_PRESETS.kid.block).toContain("马卡龙");
    expect(DESIGN_TOKEN_PRESETS.kid.block).toContain("大圆角");
    expect(DESIGN_TOKEN_PRESETS.minimal.block).toContain("#2563EB");
  });
});
