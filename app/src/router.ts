import { createRouter, createWebHashHistory } from "vue-router";
import MainLayout from "./components/layout/MainLayout.vue";
import SettingsView from "./views/SettingsView.vue";
import { pinia } from "./stores/pinia";
import { useWebchatStore } from "./stores/webchat";
import { useVideoPluginStore } from "./stores/videoPlugin";

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/", name: "workspace", component: MainLayout },
    { path: "/settings", name: "settings", component: SettingsView },
    // 视频生成终端是 OpenMotion 可选插件：未显式接入时不加载界面，也不暴露可用路由。
    {
      path: "/video",
      name: "video",
      component: () => import("./views/VideoView.vue"),
      beforeEnter: async () => {
        const videoPlugin = useVideoPluginStore(pinia);
        if (!videoPlugin.loaded) await videoPlugin.refresh();
        return videoPlugin.enabled ? true : { path: "/" };
      },
    },
  ],
});

// 离开工作台（/ → /settings）时，在路由确认前先隐藏原生子 Webview。
// 根因：RightPanel onBeforeUnmount 里的 detach() 是路由切换【后】才异步执行，
// setWebChatVisible(false) 是 async invoke，完成前原生 webview 仍残影盖在设置页右侧，
// 肉眼感知为「打开全局闪一下窗口」。这里在 beforeEach 提前 await 隐藏，
// 保证 RouterView 换到设置页时原生层已消失、无残影帧。
router.beforeEach(async (to, from) => {
  if (from.path === "/" && to.path !== "/") {
    try {
      const webchat = useWebchatStore(pinia);
      // detach 是 Tauri IPC：后端繁忙/卡住时这个 Promise 可能永不 settle，
      // 而 beforeEach 不返回导航就一直挂起，用户看到的就是「全局设置按钮点了没反应」。
      // 给隐藏动作加 1.5s 上限，超时照常放行；原生层残影由设置页自身的 overlay 逻辑兜底。
      await Promise.race([
        webchat.detach(),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (e) {
      // 隐藏失败不阻断导航：设置页照常打开，最坏情况是仍有一帧残影（可接受）
      console.error("[WebToExeLhm] 离开工作台隐藏网页失败", e);
    }
  }
  return true;
});

export default router;
