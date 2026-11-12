<script setup lang="ts">
// 竖三点「更多操作」菜单：从顶栏 TabBar 迁入代码工具栏行尾（图标按钮右侧）。
// 收纳：清空会话 / 设置 / 历史版本 / 手动确认抓取完毕 / 其他操作。
// 打开时隐藏原生 Webview（z-index 对原生层无效，须走 Tauri 隐藏），关闭后恢复。
import { nextTick, ref } from "vue";
import { useRouter } from "vue-router";
import { useTaskStore } from "../../stores/taskStore";
import { useAgentStore } from "../../stores/agent";
import { useWebchatStore } from "../../stores/webchat";
import { useLayoutStore } from "../../stores/layout";
import { usePreviewStore } from "../../stores/preview";
import { api } from "../../api/invoke";

const taskStore = useTaskStore();
const agentStore = useAgentStore();
const webchat = useWebchatStore();
const layout = useLayoutStore();
const preview = usePreviewStore();
const router = useRouter();

// ---- 三点气泡菜单 ----
const menuOpen = ref(false);
const btnEl = ref<HTMLElement | null>(null);
/** 气泡定位：跟随按钮（按钮在代码工具栏行尾，靠近窗口右上角） */
const menuStyle = ref<{ top: string; right: string }>({ top: "56px", right: "12px" });
let menuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

async function openMenu() {
  menuOpen.value = true;
  void webchat.setOverlay(true);
  await nextTick();
  const b = btnEl.value?.getBoundingClientRect();
  if (b) menuStyle.value = { top: `${b.bottom + 6}px`, right: `${window.innerWidth - b.right}px` };
}
function closeMenu() {
  if (!menuOpen.value) return;
  menuOpen.value = false;
  void webchat.setOverlay(false);
}
function toggleMenu() {
  menuOpen.value ? closeMenu() : void openMenu();
}
/** 悬停移出菜单延迟关闭，给光标从三点划到菜单留时间 */
function onMenuLeave() {
  if (menuLeaveTimer) clearTimeout(menuLeaveTimer);
  menuLeaveTimer = setTimeout(() => closeMenu(), 220);
}
function goSettings() {
  closeMenu();
  void router.push("/settings");
}
/** V6.3 上下文污染防御：清空会话（清掉中间网页历史对话 + 复位当前任务状态） */
function doClearConversation() {
  closeMenu();
  const task = taskStore.activeTask;
  if (!task) return;
  const running =
    task.status === "thinking" || task.status === "coding" || task.status === "compiling";
  if (running) {
    // 正在跑主脑：先请求后端取消（best-effort）+ 释放互斥锁 + 停看门狗，再原地复位
    void api.orchestratorCancel(task.id).catch(() => {});
    agentStore.releaseMain(task.id);
    taskStore.stopWatchdog();
  }
  // 让中间网页开新对话（桥接未就绪时静默降级，不阻断）
  void agentStore.ensureFreshChat().catch(() => {});
  // 复位当前任务态：清空日志/代码/状态，输入框解锁
  task.logs = [];
  task.currentCode = "";
  task.status = "idle";
  task.outputPath = undefined;
  task.fileUpdatedAt = undefined;
  task.fileUpdatedPath = undefined;
  // 同步清掉预览区的旧代码，避免残留"贪吃蛇"误导新任务
  preview.set("", "");
}
/** 历史版本：打开右栏执行日志（含历史任务记录） */
function openHistory() {
  closeMenu();
  layout.toggleLog();
}
const manualBusy = ref(false);
/** 手动确认抓取完毕：桥接 forceExtract 强制把网页当前代码抓回（跳过完整性校验，不再死等） */
async function doManualConfirm() {
  if (manualBusy.value) return;
  manualBusy.value = true;
  closeMenu();
  try {
    await api.execWebviewScript(
      "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.forceExtract('manual-confirm', true);",
    );
  } catch {
    /* 静默：桥接未就绪时点击无副作用 */
  } finally {
    manualBusy.value = false;
  }
}
/** 其他操作：预留占位，后续接入更多入口 */
function doMore() {
  closeMenu();
}
</script>

<template>
  <button
    ref="btnEl"
    class="kebab-btn"
    :class="{ open: menuOpen }"
    title="更多操作：清空会话 / 设置 / 历史版本 / 手动确认抓取"
    aria-label="更多操作"
    @mouseenter="openMenu"
    @click="toggleMenu"
  >
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="12" cy="19" r="1.7" />
    </svg>
  </button>

  <!-- 毛玻璃气泡菜单：Teleport 到 body 避免被父级 overflow 裁剪 -->
  <Teleport to="body">
    <div v-if="menuOpen" class="kebab-backdrop" @click="closeMenu"></div>
    <div v-if="menuOpen" class="kebab-menu" :style="menuStyle" @mouseleave="onMenuLeave">
      <button class="kebab-item" @click="doClearConversation"><span class="ki">🧹</span><span>清空当前会话</span></button>
      <button class="kebab-item" @click="goSettings"><span class="ki">📸</span><span>设置</span></button>
      <button class="kebab-item" @click="openHistory"><span class="ki">🕒</span><span>历史版本</span></button>
      <button class="kebab-item" @click="doManualConfirm"><span class="ki">✅</span><span>手动确认抓取完毕</span></button>
      <button class="kebab-item" @click="doMore"><span class="ki">⚙️</span><span>其他操作</span></button>
    </div>
  </Teleport>
</template>

<style scoped>
/* 竖三点按钮：与工具栏其他 icon-only 按钮同规格 */
.kebab-btn {
  width: 30px; height: 30px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: var(--text-muted); cursor: pointer;
  flex-shrink: 0;
}
.kebab-btn:hover, .kebab-btn.open { background: rgba(255, 255, 255, 0.08); color: var(--text-main); }
/* 气泡菜单遮罩：点击空白处关闭 */
.kebab-backdrop {
  position: fixed; inset: 0; z-index: 99998; background: transparent;
}
/* 毛玻璃气泡菜单：backdrop-blur + 半透明底 + 顶层 z-index */
.kebab-menu {
  position: fixed; z-index: 99999;
  width: 212px; padding: 6px;
  background: rgba(30, 30, 30, 0.95);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid #444; border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  display: flex; flex-direction: column; gap: 2px;
}
.kebab-item {
  display: flex; align-items: center; gap: 10px;
  width: 100%; padding: 9px 12px;
  background: transparent; border: none; border-radius: 6px;
  color: #d9d9d9; font-size: 13px; text-align: left; cursor: pointer;
  font-family: inherit;
}
.kebab-item:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
.kebab-item .ki { font-size: 14px; width: 18px; text-align: center; flex-shrink: 0; }
</style>
