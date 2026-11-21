import { createApp } from "vue";
import { listen } from "@tauri-apps/api/event";
import App from "./App.vue";
import router from "./router";
import { pinia } from "./stores/pinia";
import { useClipCodeStore } from "./stores/clipCode";
import { useSessionModeStore } from "./stores/sessionMode";
import { api } from "./api/invoke";

// 禁用默认右键菜单：避免 Webview 触发浏览器系统级原生右键菜单/权限申请弹窗
// （即那个突兀的 localhost:1420 提示框）盖在 UI 之上。
window.addEventListener("contextmenu", (e) => e.preventDefault());

// V9.0 功能③：后台剪贴板侦测（后端已做 2s 序列号探测 + 去重 + 静默失败）。
// M1 只「记录到执行日志」验证链路，不弹通知、不做意图分类（留 M2/M3）。
listen("clipboard-watch", (e) => {
  const p = e.payload as { kind: string; preview: string; bytes: number };
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  api.appendHistoryLog(day, [`[CLIP] ${p.kind} ${p.bytes}B ${p.preview}`]).catch(() => {});
  // 编程模式：剪贴板代码 → 预览 + 询问是否编译；聊天模式只记日志，不打扰
  if (p.kind === "code" && useSessionModeStore(pinia).isBuild) {
    api
      .readClipboardCode()
      .then((r) => {
        if (r && r.code) useClipCodeStore(pinia).offer(r.code);
      })
      .catch(() => {
        /* 读不到就算了：不打断用户 */
      });
  }
});

createApp(App).use(pinia).use(router).mount("#app");
