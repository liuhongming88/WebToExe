import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const mocks = vi.hoisted(() => ({ openmotionStatus: vi.fn() }));
vi.mock("../src/api/invoke", () => ({
  api: { openmotionStatus: mocks.openmotionStatus },
}));

import { isVideoPluginEnabled, useVideoPluginStore } from "../src/stores/videoPlugin";

const read = (path: string) => readFileSync(resolve(__dirname, path), "utf8");
const status = (configured: boolean, valid: boolean, kitRegistered: boolean) => ({
  configured,
  valid,
  kitRegistered,
});

describe("视频域可选插件", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mocks.openmotionStatus.mockReset();
  });

  it("默认关闭，只有用户显式配置且源码、技能包均就位才启用", async () => {
    expect(isVideoPluginEnabled(null)).toBe(false);
    expect(isVideoPluginEnabled(status(false, true, true))).toBe(false);
    expect(isVideoPluginEnabled(status(true, false, true))).toBe(false);
    expect(isVideoPluginEnabled(status(true, true, false))).toBe(false);
    expect(isVideoPluginEnabled(status(true, true, true))).toBe(true);

    const store = useVideoPluginStore();
    expect(store.loaded).toBe(false);
    expect(store.enabled).toBe(false);
    mocks.openmotionStatus.mockResolvedValue(status(true, true, true));
    await expect(store.refresh()).resolves.toBe(true);
    expect(store.loaded).toBe(true);
    expect(store.enabled).toBe(true);
  });

  it("复用面板已探测状态，不重复发起依赖探测", () => {
    const store = useVideoPluginStore();
    store.apply(status(true, true, true));
    expect(store.loaded).toBe(true);
    expect(store.enabled).toBe(true);
    expect(mocks.openmotionStatus).not.toHaveBeenCalled();
  });

  it("状态探测失败时保持关闭，不伪造插件可用", async () => {
    mocks.openmotionStatus.mockRejectedValue(new Error("IPC 未就绪"));
    const store = useVideoPluginStore();
    await expect(store.refresh()).resolves.toBe(false);
    expect(store.loaded).toBe(true);
    expect(store.enabled).toBe(false);
  });

  it("路由懒加载并守卫生效，核心入口仅对启用状态显示", () => {
    const router = read("../src/router.ts");
    expect(router).toContain('component: () => import("./views/VideoView.vue")');
    expect(router).toContain("beforeEnter");
    expect(router).toContain("useVideoPluginStore(pinia)");

    const hub = read("../src/components/ExtensionHub.vue");
    expect(hub).toContain("useVideoPluginStore");
    expect(hub).toContain("videoPlugin.enabled");
    // 工具卡 / 命令面板都由 store 派生（模板绑定的符号名是稳定面，不锁 computed 写法）
    expect(hub).toContain("toolCards");

    const palette = read("../src/components/code/CommandPalette.vue");
    expect(palette).toContain("useVideoPluginStore");
    expect(palette).toContain("commands");
    expect(palette).toContain("videoPlugin.enabled");
  });

  it("主壳只在插件启用后轮询交接单，后端也不默认启动视频 HTTP 服务", () => {
    const main = read("../src/components/layout/MainLayout.vue");
    expect(main).toContain("void videoPlugin.refresh()");
    expect(main).toContain("() => videoPlugin.enabled");
    // 启停必须成对出现在同一处 watch 回调里，不锁 if/else 的具体写法
    expect(main).toContain("startVideoHandoffWatch()");
    expect(main).toContain("stopVideoHandoffWatch()");

    const openmotion = read("../src-tauri/src/commands/openmotion.rs");
    expect(openmotion).toContain("pub(crate) fn video_plugin_enabled()");
    expect(openmotion).toMatch(/configured\s*&&\s*looks_like_root\(&root\)/);
    expect(openmotion).toContain("pub(crate) fn spawn_video_api_if_enabled()");
    expect(openmotion).toContain("if !video_plugin_enabled()");

    const lib = read("../src-tauri/src/lib.rs");
    expect(lib).toContain("commands::openmotion::spawn_video_api_if_enabled()");
    expect(lib).not.toMatch(/gateway_on[\s\S]{0,1800}gateway::video_api::start\(\)/);
  });

  it("显式接入后立即可用，且真实质量门与 hyperframes 渲染能力保留", () => {
    const openmotion = read("../src-tauri/src/commands/openmotion.rs");
    const install = openmotion.slice(openmotion.indexOf("pub async fn openmotion_install"), openmotion.indexOf("fn log_line"));
    const setRoot = openmotion.slice(openmotion.indexOf("pub fn openmotion_set_root"), openmotion.indexOf("pub fn openmotion_start"));
    expect(install).toContain("spawn_video_api_if_enabled()");
    expect(setRoot).toContain("spawn_video_api_if_enabled()");

    const panel = read("../src/components/hub/McpHubPanel.vue");
    expect(panel).toContain("打开视频工作台");
    expect(panel).toContain('router.push("/video")');
    expect(panel).toContain("videoPlugin.apply(om.value)");
    expect(panel).not.toContain("await videoPlugin.refresh()");

    const video = read("../src-tauri/src/commands/video.rs");
    expect(video).toContain("pub async fn video_render");
    expect(video).toContain("hyperframes");
    expect(video).toContain("pub fn evaluate");
    expect(read("../src/api/modules/video.ts")).toContain('"video_render"');
  });
});
