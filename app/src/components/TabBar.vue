<template>
  <div class="tab-bar">
    <div
      v-for="task in taskStore.taskList"
      :key="task.id"
      :class="['tab-item', { active: task.id === taskStore.activeTaskId }]"
      @click="taskStore.switchTask(task.id)"
    >
      <span class="status-dot" :class="task.status"></span>
      <span class="tab-name">{{ task.name }}</span>
      <button
        class="tab-close"
        title="关闭任务"
        @click.stop="handleCloseTask(task)"
      >
        ×
      </button>
    </div>
    <!-- 新建任务按钮 -->
    <button class="new-tab-btn" @click="handleNewTask"> + </button>
    <!-- 更多操作：竖三点，悬停/点击弹毛玻璃气泡菜单（原「清空会话」按钮已收敛进此菜单） -->
    <button
      class="kebab-btn"
      title="更多操作"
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
  </div>

  <!-- 三点气泡菜单：毛玻璃 + 顶层 z-index，Teleport 到 body 避免被父级 overflow 裁剪。
       打开时隐藏原生 Webview（z-index 对原生层无效，须走 Tauri 隐藏），关闭后恢复。 -->
  <Teleport to="body">
    <div v-if="menuOpen" class="kebab-backdrop" @click="closeMenu"></div>
    <div v-if="menuOpen" class="kebab-menu" @mouseleave="onMenuLeave">
      <button class="kebab-item" @click="doClearConversation"><span class="ki">🧹</span><span>清空当前会话</span></button>
      <button class="kebab-item" @click="goSettings"><span class="ki">📸</span><span>设置</span></button>
      <button class="kebab-item" @click="openHistory"><span class="ki">🕒</span><span>历史版本</span></button>
      <button class="kebab-item" @click="doManualConfirm"><span class="ki">✅</span><span>手动确认抓取完毕</span></button>
      <button class="kebab-item" @click="doMore"><span class="ki">⚙️</span><span>其他操作</span></button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useTaskStore } from "../stores/taskStore";
import { useBuildStore } from "../stores/build";
import { useAgentStore } from "../stores/agent";
import { useWebchatStore } from "../stores/webchat";
import { useLayoutStore } from "../stores/layout";
import { api } from "../api/invoke";
import type { TaskContext } from "../stores/taskStore";

const taskStore = useTaskStore();
const buildStore = useBuildStore();
const agentStore = useAgentStore();
const webchat = useWebchatStore();
const layout = useLayoutStore();
const router = useRouter();

// 关键同步：taskStore.activeTaskId 一变化，buildStore.activeTabId 必须跟随。
// 否则切换 Tab 后 build 的 getters/start() 仍指向旧 Tab 的构建状态 → 日志串线（污染）。
// immediate: 首次挂载（含单 Tab 场景）也强制对齐，杜绝 buildStore 滞留 'default' 造成误路由。
watch(
  () => taskStore.activeTaskId,
  (id) => {
    if (id) buildStore.setActiveTab(id);
  },
  { immediate: true },
);

const handleNewTask = () => {
  const name = prompt("请输入任务名称 (例如: 贪吃蛇大屏):");
  if (name) taskStore.createTask(name);
};

// V6.3 上下文污染防御：清空会话（清掉中间网页历史对话 + 复位当前任务状态）。
// 现在收纳在顶栏「更多操作」气泡菜单里，不再常驻占位。
const handleClearConversation = () => {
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
  void import("../stores/preview").then(({ usePreviewStore }) => {
    usePreviewStore().set("", "");
  });
};

// Step 3 内存回收：关闭 Tab = 清 taskStore 数据 + 释放主脑互斥锁（运行中则先取消）
// + 清 buildStore 该 Tab 的构建状态/反向映射。两者必须成对调用，防状态串线与泄漏。
const handleCloseTask = (task: TaskContext) => {
  const running =
    task.status === "thinking" || task.status === "coding" || task.status === "compiling";
  if (running && !confirm(`任务「${task.name}」正在运行，关闭将中止该任务。确认关闭？`)) {
    return;
  }
  taskStore.disposeTab(task.id);
  buildStore.disposeTab(task.id);
};

// ---- 三点气泡菜单 ----
const menuOpen = ref(false);
let menuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

function openMenu() {
  menuOpen.value = true;
  void webchat.setOverlay(true);
}
function closeMenu() {
  if (!menuOpen.value) return;
  menuOpen.value = false;
  void webchat.setOverlay(false);
}
function toggleMenu() {
  menuOpen.value ? closeMenu() : openMenu();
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
function doClearConversation() {
  closeMenu();
  handleClearConversation();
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

<style scoped>
.tab-bar {
  display: flex;
  background: #1e1e24;
  padding: 4px 8px;
  gap: 4px;
  border-bottom: 1px solid #333;
}
.tab-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  background: #2a2a35;
  border-radius: 6px 6px 0 0;
  cursor: pointer;
  font-size: 13px;
  color: #aaa;
  user-select: none;
}
.tab-item.active {
  background: #333342;
  color: #fff;
  border-top: 2px solid #007acc;
}
.tab-name {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #555;
  flex-shrink: 0;
}
.status-dot.thinking { background: #f1c40f; }
.status-dot.compiling { background: #3498db; }
.status-dot.success { background: #2ecc71; }
.status-dot.error { background: #e74c3c; }
.tab-close {
  background: transparent;
  border: none;
  color: #777;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 3px;
  flex-shrink: 0;
}
.tab-close:hover {
  background: #e74c3c;
  color: #fff;
}
.new-tab-btn {
  background: transparent;
  border: none;
  color: #aaa;
  font-size: 18px;
  cursor: pointer;
  padding: 0 10px;
}
.new-tab-btn:hover { color: #fff; }
/* 竖三点按钮 */
.kebab-btn {
  margin-left: 6px;
  width: 28px; height: 28px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: 5px;
  background: transparent; color: #aaa; cursor: pointer;
  flex-shrink: 0;
}
.kebab-btn:hover { background: #333342; color: #fff; }
/* 气泡菜单遮罩：点击空白处关闭 */
.kebab-backdrop {
  position: fixed; inset: 0; z-index: 99998; background: transparent;
}
/* 毛玻璃气泡菜单：backdrop-blur + 半透明底 + 顶层 z-index */
.kebab-menu {
  position: fixed; top: 52px; right: 12px; z-index: 99999;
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
