// 像素工坊第一阶段：只在扩展中心落地本地独立 Tab。
// 接线契约：Tab 类型、tabs 数组、页面挂载、深链类型与面板边界必须同时存在；
// 面板必须如实标注当前还是骨架，不能把未接入的本地脚本 / Agent 工具写成已可用。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const HUB = "../src/components/ExtensionHub.vue";
const PANEL = "../src/components/hub/PixelWorkshopPanel.vue";
const HUB_TABS = "../src/components/dev/hubTabs.ts";
const LAYOUT = "../src/components/layout/MainLayout.vue";

describe("扩展中心 · 像素工坊本地 Tab", () => {
  it("ExtensionHub 注册 pixel Tab 并挂载独立面板", () => {
    const hub = read(HUB);
    expect(hub).toContain('import PixelWorkshopPanel from "./hub/PixelWorkshopPanel.vue"');
    expect(hub).toContain('| "pixel"');
    expect(hub).toContain('{ id: "pixel", label: "像素工坊"');
    expect(hub).toContain('v-show="activeTab === \'pixel\'"');
    expect(hub).toContain("<PixelWorkshopPanel />");
  });

  it("深链类型允许从工具岛 / 托盘直达像素工坊", () => {
    const types = read(HUB_TABS);
    expect(types).toContain('| "pixel"');
    const layout = read(LAYOUT);
    expect(layout).toContain("openHubFromDev(tab: HubTab)");
  });

  it("面板如实标记骨架状态，并保留像素阵列拆解与外发边界", () => {
    const panel = read(PANEL);
    expect(panel).toContain("本地骨架 · 适配器待接入");
    expect(panel).toContain("像素阵列拆解、NPY 保存、还原比对");
    expect(panel).toContain("pixel_decompose");
    expect(panel).toContain("不是设计稿语义拆层");
    expect(panel).toContain("可能外发的能力默认关闭");
    expect(panel).not.toContain("api.deconstruct");
    expect(panel).not.toContain("fetch(");
  });
});
