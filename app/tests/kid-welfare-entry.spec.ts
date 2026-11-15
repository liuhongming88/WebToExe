// 儿童模式右上角 🎁 → 扩展中心【Token 福利】Tab 的接线契约测试。
//
// 为什么不 mount 组件：KidHome 依赖 @tauri-apps/api/window、agent/build/webchat 等一堆 store，
// mount 成本高且要 mock 掉半个世界；而这条链路只有「按钮 → emit → 父级开弹层 + focusTab」三跳，
// 用源码契约守住「谁把接线拆了 / 谁又塞回第二个实例」这类事故就够了，跑得还飞快。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const KID = "../src/components/kid/KidHome.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";
const HUB = "../src/components/ExtensionHub.vue";

describe("儿童模式 🎁 直达 Token 福利 Tab", () => {
  it("KidHome 右上角有 🎁 按钮并 emit open-welfare", () => {
    const src = read(KID);
    // 1. 声明了事件（而不是直接 import 扩展中心：儿童模式不该自己持有那个实例）
    expect(src).toMatch(/defineEmits<\{[^}]*open-welfare/);
    // 2. 按钮存在且点击即 emit
    expect(src).toContain("welfare-btn");
    expect(src).toMatch(/@click\.stop="[^"]*emit\('open-welfare'\)"/);
    // 3. 按钮必须落在右上角容器 .top-actions 里（挪到别处就不叫「右上角直达」了）
    const actionsStart = src.indexOf('class="top-actions"');
    const actionsEnd = src.indexOf('class="palette-wrap"');
    expect(actionsStart).toBeGreaterThan(-1);
    expect(actionsEnd).toBeGreaterThan(actionsStart);
    expect(src.slice(actionsStart, actionsEnd)).toContain("welfare-btn");
  });

  it("MainLayout 收到事件后开弹层并 focusTab('token')", () => {
    const src = read(LAYOUT);
    expect(src).toContain('@open-welfare="openTokenFromKid"');
    const at = src.indexOf("async function openTokenFromKid");
    expect(at, "找不到 openTokenFromKid").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 500);
    expect(fn).toContain("showExtension.value = true");
    expect(fn).toContain('focusTab?.("token")');
    // 必须先等一帧再切 Tab，否则打在上一个实例上无效
    expect(fn).toContain("await nextTick()");
  });

  it("扩展中心实例只有一个、且在 rail 之外（儿童模式没有 rail 也能弹）", () => {
    const src = read(LAYOUT);
    const instances = src.match(/<ExtensionHub[\s>]/g) ?? [];
    expect(instances, "只能有一个 ExtensionHub 实例，否则 focusTab 会打错对象").toHaveLength(1);
    // rail 是 v-if="!kid.enabled"，实例若留在里面，儿童模式就永远弹不出来
    const navStart = src.indexOf('<nav v-if="!kid.enabled"');
    const navEnd = src.indexOf("</nav>", navStart);
    expect(navStart).toBeGreaterThan(-1);
    expect(navEnd).toBeGreaterThan(navStart);
    expect(src.slice(navStart, navEnd)).not.toContain("<ExtensionHub");
  });

  it("ExtensionHub 暴露 focusTab 且 token 是合法 Tab", () => {
    const src = read(HUB);
    expect(src).toContain("defineExpose({ focusTab })");
    expect(src).toMatch(/type ExtTab = [^;]*"token"/);
    expect(src).toContain('{ id: "token"');
  });
});
