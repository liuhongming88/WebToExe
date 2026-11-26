// 儿童面板「🧮 错题讲解」技能按钮接线契约。
// 位置要求：必须在「🧩 物品拆解」左边；点击打开小棒动态讲解，不触发选图/拆解链路。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const KID = read("../src/components/kid/KidHome.vue");
const STICKS = read("../src/components/kid/KidMathSticks.vue");
const MODEL = read("../src/components/kid/mathSticks.ts");

describe("儿童面板 · 🧮 错题讲解技能按钮", () => {
  it("按钮位于「物品拆解」左边", () => {
    const math = KID.indexOf('class="big-btn jelly math"');
    const disasm = KID.indexOf('class="big-btn jelly disasm"');
    expect(math, "找不到错题讲解按钮").toBeGreaterThan(-1);
    expect(disasm, "找不到物品拆解按钮").toBeGreaterThan(-1);
    expect(math).toBeLessThan(disasm);
  });

  it("点击只打开小棒讲解，不进入选图/拆解模式", () => {
    const at = KID.indexOf('class="big-btn jelly math"');
    const end = KID.indexOf("</button>", at);
    const btn = KID.slice(at, end);
    expect(btn).toContain("sticksOpen = true");
    expect(btn).not.toContain("pickPhoto");
    expect(btn).not.toContain("disasmMode");
    expect(KID).toContain("<KidMathSticks");
    expect(KID).toContain('@close="sticksOpen = false"');
  });

  it("讲解组件包含进位/退位步骤控制与彩色小棒", () => {
    expect(STICKS).toContain("小棒");
    expect(STICKS).toContain("STICK_COLORS");
    expect(STICKS).toContain("下一步");
    expect(STICKS).toContain("再讲一次");
    // 进位/退位的讲解文案在步骤模型里
    expect(MODEL).toContain("满十");
    expect(MODEL).toContain("拆开 1 捆十");
    expect(MODEL).toContain("个位不够减");
  });
});
