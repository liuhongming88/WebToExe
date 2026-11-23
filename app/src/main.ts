import { createApp } from "vue";
import { listen } from "@tauri-apps/api/event";
import App from "./App.vue";
import router from "./router";
import { pinia } from "./stores/pinia";
import { useClipCodeStore } from "./stores/clipCode";
import { useClipImageStore } from "./stores/clipImage";
import { useLayoutStore } from "./stores/layout";
import { useSessionModeStore } from "./stores/sessionMode";
import { useTaskQueueStore } from "./stores/taskQueue";
import { useLogStore } from "./stores/log";
import { useToastStore } from "./stores/toast";
import { clipboardFeedback } from "./utils/clipboardFeedback";
import { api } from "./api/invoke";

// 禁用默认右键菜单：避免 Webview 触发浏览器系统级原生右键菜单/权限申请弹窗
// （即那个突兀的 localhost:1420 提示框）盖在 UI 之上。
window.addEventListener("contextmenu", (e) => e.preventDefault());

// V9.0 功能③：后台剪贴板侦测（后端已做 0.5s 序列号探测 + 去重 + 静默失败）。
// M1 只「记录到执行日志」验证链路，不弹通知、不做意图分类（留 M2/M3）。
// 剪贴板侦测默认关闭（隐私）：只有用户上次显式打开过，启动时才恢复后台侦测。
// 开关状态存在 localStorage（设置→通用→剪贴板侦测）。没开过 = 后端线程根本不启动。
listen("clipboard-watch", (e) => {
  const p = e.payload as {
    kind: string;
    preview: string;
    bytes: number;
    imagePath?: string;
    imageDataUrl?: string;
  };
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  api.appendHistoryLog(day, [`[CLIP] ${p.kind} ${p.bytes}B ${p.preview}`]).catch(() => {});
  // 网址 / 长文本：给一句轻量提示，避免「识别到了却毫无反馈」
  const feedback = clipboardFeedback(p);
  if (feedback) useToastStore(pinia).push(feedback, 3000);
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
  // 截图请缨：先弹气泡（缩略图），OCR 结果由 clipboard-ocr 补上。
  if (p.kind === "image" && p.imagePath && useSessionModeStore(pinia).isBuild) {
    useClipImageStore(pinia).offer(p);
  }
});

listen("clipboard-ocr", (e) => {
  const p = e.payload as { imagePath?: string; text?: string; ok?: boolean };
  if (!p?.imagePath) return;
  useClipImageStore(pinia).applyOcr({
    imagePath: p.imagePath,
    text: p.text || "",
    ok: !!p.ok,
  });
});

// 托盘右键「常用设置」：后端已先把窗口恢复，这里只负责路由到设置页。
// 用 push 而不是 replace：用户从设置页点返回能回到工作台原状态。
listen("tray://open-settings", () => {
  void router.push("/settings");
});

// 托盘右键「极客白嫖控制台 / 圆桌日志」：目标是扩展中心里的某个 Tab。
// 若当前停在设置页，先切回工作台（MainLayout 挂载后消费标志并 focusTab）。
listen("tray://open-hub", async (e) => {
  const tab = String(e.payload ?? "").trim();
  if (!tab) return;
  if (router.currentRoute.value.path !== "/") {
    await router.push("/");
  }
  useLayoutStore(pinia).requestOpenHubTab(tab);
});

// L6 内核命门：账本/圆桌日志落盘失败必须红字可见。
// 后端以前用 `let _ = append(...)` 吞掉错误 → "预算开着、账本全空、没人知道"。
// 现在统一走 `kernel://error`：执行日志一条红色 + toast 一条，绝不静默。
listen("kernel://error", (e) => {
  const p = e.payload as { code?: string; message?: string };
  const msg = p?.message || "内核落盘失败";
  useLogStore(pinia).push("SYS", msg, "err");
  useToastStore(pinia).push(msg, 8000);
});

// 任务队列重启恢复：待执行任务保留、失败原因不丢；重启前运行中的任务转为「中断」，
// 绝不自动重放写盘/编译，等用户显式续跑。
useTaskQueueStore(pinia).restore();

createApp(App).use(pinia).use(router).mount("#app");

// 启动时恢复"剪贴板侦测"开关（默认关）。失败不打扰：只是没开侦测而已。
if (localStorage.getItem("wte.clipboardWatch") === "1") {
  api.clipboardWatchSet(true).catch(() => {
    /* 后端未就绪（浏览器预览 / 单测环境）→ 忽略 */
  });
}
