import { createApp } from "vue";
import { listen } from "@tauri-apps/api/event";
// 设计令牌必须最先加载：全站颜色 / 圆角 / 字号 / 字体的唯一真源（App.vue 的旧变量指向这里）
import "./styles/tokens.css";
import App from "./App.vue";
import router from "./router";
import { pinia } from "./stores/pinia";
import { useClipCodeStore } from "./stores/clipCode";
import { useClipImageStore } from "./stores/clipImage";
import { useLayoutStore } from "./stores/layout";
import { useSessionModeStore } from "./stores/sessionMode";
import { useTaskQueueStore } from "./stores/taskQueue";
import { useArtifactsStore } from "./stores/artifacts";
import { useProjectStore } from "./stores/project";
import { useDevmodeStore } from "./stores/devmode";
import { useLogStore } from "./stores/log";
import { useToastStore } from "./stores/toast";
import { useOrchestratorStore } from "./stores/orchestrator";
import { useEmployeeStore } from "./stores/employee";
import { clipboardFeedback, type ClipboardWatchPayload } from "./utils/clipboardFeedback";
import { api, errMsg } from "./api/invoke";

// 禁用默认右键菜单：避免 Webview 触发浏览器系统级原生右键菜单/权限申请弹窗
// （即那个突兀的 localhost:1420 提示框）盖在 UI 之上。
window.addEventListener("contextmenu", (e) => e.preventDefault());

// V9.0 功能③：后台剪贴板侦测（后端已做 0.5s 序列号探测 + 去重 + 静默失败）。
// M1 只「记录到执行日志」验证链路，不弹通知、不做意图分类（留 M2/M3）。
// 剪贴板侦测默认关闭（隐私）：只有用户上次显式打开过，启动时才恢复后台侦测。
// 开关状态存在 localStorage（设置→通用→剪贴板侦测）。没开过 = 后端线程根本不启动。
listen("clipboard-watch", (e) => {
  const p = e.payload as ClipboardWatchPayload;
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  api.appendHistoryLog(day, [`[CLIP] ${p.kind} ${p.bytes}B ${p.preview}`]).catch(() => {});
  // 网址 / 长文本：给一句轻量提示，避免「识别到了却毫无反馈」
  const feedback = clipboardFeedback(p);
  if (feedback) useToastStore(pinia).push(feedback, 3000);
  // 编程模式：使用事件里的捕获快照生成确认条，绝不重读可能已变化的系统剪贴板。
  if (p.kind === "code" && p.content && useSessionModeStore(pinia).isBuild) {
    useClipCodeStore(pinia).offer(p.content);
  }
  // 截图请缨：先弹气泡（缩略图），OCR 结果由 clipboard-ocr 补上。
  if (p.kind === "image" && p.imagePath && useSessionModeStore(pinia).isBuild) {
    useClipImageStore(pinia).offer(p);
  }
});

// 系统通知「是，立即分析」：分析通知绑定的捕获快照，而非当前剪贴板。
listen("clipboard://analyze", async (e) => {
  const p = e.payload as ClipboardWatchPayload;
  if (router.currentRoute.value.path !== "/") await router.push("/");
  // 分析结果由开发者终端 / 截图气泡展示；这是用户显式确认后的界面切换。
  useSessionModeStore(pinia).setMode("build");

  if (p.kind === "image" && p.imagePath) {
    const clip = useClipImageStore(pinia);
    // 原事件已建气泡时保留异步 OCR 结果，不能确认时重置掉。
    if (clip.pending?.imagePath !== p.imagePath) clip.offer(p);
    await clip.analyze();
    return;
  }

  const content = p.content;
  if (p.kind !== "code" || !content?.trim()) return;
  const dev = useDevmodeStore(pinia);
  await dev.chatOnly(
    `请分析以下从剪贴板捕获的报错或代码，说明问题原因并给出修复建议。只分析，不修改文件、不编译：\n\n${content}`,
  );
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

// V9.0 多端协同：手机 / 远程下发的任务交给本机**真实总控**执行，完成后回执给后端。
// 后端用 oneshot + 15 分钟超时等待：只有前端迟迟不回执才降级到本地 g++ 兜底。
listen("remote://task", async (e) => {
  const p = e.payload as {
    sessionId?: string;
    taskId?: string;
    prompt?: string;
    employee?: string;
  };
  const taskId = String(p?.taskId || "").trim();
  const prompt = String(p?.prompt || "").trim();
  if (!taskId) return;
  if (!prompt) {
    await api.remoteTaskResult(taskId, false, "远程任务缺少 prompt，未执行").catch(() => {});
    return;
  }
  const log = useLogStore(pinia);
  const from = log.entries.length;
  let relayedId = from > 0 ? log.entries[from - 1].id : 0;
  // 真实流式转发：把本机执行过程中新增的日志行按 500ms 批量回推手机端。
  // 只转发真实执行日志，不制造任何假进度；手机断开时 IPC 返回 false，静默忽略。
  const relayOnce = () => {
    const fresh = log.entries.filter((x) => x.id > relayedId && x.tag !== "USER");
    if (!fresh.length) return;
    relayedId = fresh[fresh.length - 1].id;
    const chunk = fresh
      .map((x) => `[${x.tag}] ${x.text}`)
      .join("\n")
      .slice(0, 8000);
    void api.remoteTaskProgress(taskId, `${chunk}\n`).catch(() => {});
  };
  const relayTimer = setInterval(relayOnce, 500);
  const orch = useOrchestratorStore(pinia);
  let ok = false;
  let reason = "";
  try {
    // 远程协同保留员工/专家身份（断点4 修复）：手机下发的 @专家 任务不再退化为普通派发，
    // 而是按专家身份注入 persona + 挂载技能，再交给本机真实总控；未知员工降级原派发。
    const empId = String(p?.employee || "").trim();
    const finalPrompt = empId
      ? await useEmployeeStore(pinia).prepareRemoteDispatch(empId, prompt)
      : prompt;
    // wait=true：开发者模式也等工具闭环真正结束，避免提前报「已完成」
    ok = await orch.dispatch(finalPrompt, true);
    if (!ok) reason = empId ? "远程员工派发失败" : "本机总控执行失败";
  } catch (err) {
    reason = errMsg(err);
  } finally {
    clearInterval(relayTimer);
    relayOnce();
  }
  const recent = log.entries.slice(from).filter((x) => x.tag !== "USER");
  const tail =
    (ok
      ? [...recent].reverse().find((x) => x.level === "ok")?.text
      : [...recent].reverse().find((x) => x.level === "err")?.text) || "";
  const summary = (tail || reason || (ok ? "本机真实总控已完成任务" : "本机真实总控执行中止"))
    .replace(/\s+/g, " ")
    .slice(0, 300);
  await api.remoteTaskResult(taskId, ok, summary).catch(() => {});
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

// 系统通知深链：恢复主窗口后切到产物所属项目，并滚动高亮对应卡片。
listen("tray://open-artifact", async (e) => {
  const p = e.payload as { path?: string; root?: string | null };
  if (!p?.path) return;
  if (router.currentRoute.value.path !== "/") await router.push("/");
  const project = useProjectStore(pinia);
  const artifacts = useArtifactsStore(pinia);
  const norm = (v?: string | null) =>
    String(v || "").replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "").toLowerCase();
  if (p.root && norm(p.root) !== norm(project.root)) {
    const switched = await project.switchTo(p.root);
    if (!switched.ok) {
      useToastStore(pinia).push("产物所属项目已不可用，请在项目列表中确认", 4000);
      return;
    }
  }
  artifacts.focus(p.path);
  await artifacts.refresh(p.root || project.root);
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
