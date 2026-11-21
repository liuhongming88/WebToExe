import { createApp } from "vue";
import App from "./App.vue";
import router from "./router";
import { pinia } from "./stores/pinia";
import { installThrottleProbe } from "./probe/throttleProbe";

// 禁用默认右键菜单：避免 Webview 触发浏览器系统级原生右键菜单/权限申请弹窗
// （即那个突兀的 localhost:1420 提示框）盖在 UI 之上。
window.addEventListener("contextmenu", (e) => e.preventDefault());

// 后台节流探针：只在「窗口隐藏到托盘」后记录一次定时器实际间隔（诊断 V9.0 挂机可行性）
installThrottleProbe();

createApp(App).use(pinia).use(router).mount("#app");
