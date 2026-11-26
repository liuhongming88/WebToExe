// @vitest-environment jsdom
// 儿童面板「🧮 错题讲解」交互测试：快捷例题 → 下一步 → 小棒数量变化。
import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import KidMathSticks from "../src/components/kid/KidMathSticks.vue";

function mountSticks() {
  return mount(KidMathSticks, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
}

describe("小棒讲解组件", () => {
  it("隐藏时不渲染弹层", () => {
    const w = mount(KidMathSticks, { props: { visible: false }, global: { stubs: { teleport: true } } });
    expect(w.find(".sticks-mask").exists()).toBe(false);
  });

  it("默认 8 + 7：第一步显示 8 根 + 7 根单棒", () => {
    const w = mountSticks();
    expect(w.text()).toContain("小棒讲解");
    expect(w.text()).toContain("8 + 7");
    expect(w.findAll(".single-stick")).toHaveLength(15);
    expect(w.findAll(".bundle")).toHaveLength(0);
  });

  it("下一步推进到满十捆起来：出现 1 捆 + 5 根", async () => {
    const w = mountSticks();
    const next = w.findAll("button").find((b) => b.text().includes("下一步"));
    expect(next).toBeTruthy();
    await next!.trigger("click");
    await next!.trigger("click");
    await nextTick();
    expect(w.text()).toContain("满十就捆起来");
    expect(w.findAll(".bundle")).toHaveLength(1);
    expect(w.findAll(".single-stick")).toHaveLength(5);
  });

  it("切到 32 − 15：退位步骤把 1 捆拆成 10 根", async () => {
    const w = mountSticks();
    const chip = w.findAll("button").find((b) => b.text().includes("32"));
    expect(chip).toBeTruthy();
    await chip!.trigger("click");
    const next = w.findAll("button").find((b) => b.text().includes("下一步"));
    await next!.trigger("click");
    await nextTick();
    expect(w.text()).toContain("个位不够减");
    expect(w.findAll(".bundle")).toHaveLength(2);
    expect(w.findAll(".single-stick")).toHaveLength(12);
  });

  it("走到最后显示答案，并可再讲一次", async () => {
    const w = mountSticks();
    for (let i = 0; i < 10; i++) {
      const next = w.findAll("button").find((b) => b.text().includes("下一步"));
      if (!next) break;
      await next.trigger("click");
      await nextTick();
    }
    expect(w.text()).toContain("所以 8 + 7 = 15");
    expect(w.findAll("button").some((b) => b.text().includes("再讲一次"))).toBe(true);
  });
});
