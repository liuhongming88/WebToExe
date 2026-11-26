<script setup lang="ts">
// 竖三点「更多操作」菜单：只放真正的工具型动作，不再堆砌业务功能。
// 已迁出（2026-11 去冗）：
//   - 清空会话 → 输入框右侧独立 🧹 图标（二次确认）
//   - 历史版本 → 代码预览面板顶部图标（本来就有）
//   - 手动确认抓取完毕 → 仅当网页监工等待超 8 秒时在底部临时悬浮（MainLayout）
import { nextTick, ref } from "vue";
import { useTaskStore } from "../../stores/taskStore";
import { useProjectStore } from "../../stores/project";
import { useChatStore } from "../../stores/chat";
import { useToastStore } from "../../stores/toast";
import { api, errMsg } from "../../api/invoke";

const taskStore = useTaskStore();
const project = useProjectStore();
const chat = useChatStore();
const toast = useToastStore();

// ---- 三点气泡菜单 ----
const menuOpen = ref(false);
const btnEl = ref<HTMLElement | null>(null);
/** 气泡定位：跟随按钮（按钮在代码工具栏行尾，靠近窗口右上角） */
const menuStyle = ref<{ top: string; right: string }>({ top: "56px", right: "12px" });
let menuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

async function openMenu() {
  menuOpen.value = true;
  await nextTick();
  const b = btnEl.value?.getBoundingClientRect();
  if (b) menuStyle.value = { top: `${b.bottom + 6}px`, right: `${window.innerWidth - b.right}px` };
}
function closeMenu() {
  if (!menuOpen.value) return;
  menuOpen.value = false;
}
function toggleMenu() {
  menuOpen.value ? closeMenu() : void openMenu();
}
/** 悬停移出菜单延迟关闭，给光标从三点划到菜单留时间 */
function onMenuLeave() {
  if (menuLeaveTimer) clearTimeout(menuLeaveTimer);
  menuLeaveTimer = setTimeout(() => closeMenu(), 220);
}

/** 导出聊天记录：把当前对话气泡 + 任务日志落成 Markdown，走浏览器下载 */
function exportChat() {
  closeMenu();
  const bubbles = chat.bubbles;
  const logs = taskStore.activeTask?.logs ?? [];
  if (!bubbles.length && !logs.length) {
    toast.push("暂无可导出的对话记录", 3000);
    return;
  }
  const fmt = (ts: number) => new Date(ts).toLocaleString("zh-CN", { hour12: false });
  const lines: string[] = [
    "# WebToExeLhm 对话记录",
    "",
    `导出时间：${fmt(Date.now())}`,
    `项目目录：${project.root || "（未选择）"}`,
    "",
    "## 对话",
    "",
  ];
  for (const b of bubbles) {
    const who = b.role === "user" ? "我" : b.role === "ai" ? "AI" : "系统";
    lines.push(`### ${who} · ${fmt(b.ts)}`, "", b.text, "");
  }
  if (logs.length) {
    lines.push("## 任务日志", "");
    for (const l of logs) lines.push(`- [${l.type}] ${fmt(l.timestamp)} ${l.message}`);
    lines.push("");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `WebToExeLhm-对话-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.md`;
  a.click();
  URL.revokeObjectURL(url);
  toast.push("已导出聊天记录到下载目录", 3000);
}

/** 打开日志目录：直接调后端在资源管理器里定位日志文件夹 */
async function openLogDir() {
  closeMenu();
  try {
    await api.openLogDir();
  } catch (e) {
    toast.push(`打开日志目录失败：${errMsg(e)}`, 4000);
  }
}

/** 打开项目目录：没选项目时给出明确提示，不静默失败 */
async function openProjectDir() {
  closeMenu();
  if (!project.root) {
    toast.push("请先选择项目目录", 3000);
    return;
  }
  try {
    await api.revealLocalPath(project.root);
  } catch (e) {
    toast.push(`打开项目目录失败：${errMsg(e)}`, 4000);
  }
}
</script>

<template>
  <button
    ref="btnEl"
    class="kebab-btn"
    :class="{ open: menuOpen }"
    title="更多操作：导出聊天记录 / 打开日志目录 / 打开项目目录"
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
      <div class="kebab-head">MORE ACTIONS</div>
      <button class="kebab-item" @click="exportChat">
        <span class="ki">📤</span>
        <span class="kt">导出聊天记录</span>
        <span class="kk">.md</span>
      </button>
      <button class="kebab-item" @click="openLogDir">
        <span class="ki">📂</span>
        <span class="kt">打开日志目录</span>
        <span class="kk">logs</span>
      </button>
      <button class="kebab-item" @click="openProjectDir">
        <span class="ki">📁</span>
        <span class="kt">打开项目目录</span>
        <span class="kk">src</span>
      </button>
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
  width: 232px; padding: 6px;
  background: rgba(24, 26, 31, 0.96);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid rgba(0, 255, 170, 0.22); border-radius: 10px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(0, 255, 170, 0.06) inset;
  display: flex; flex-direction: column; gap: 2px;
}
.kebab-head {
  padding: 6px 10px 4px;
  font-size: var(--fs-12); letter-spacing: 1.6px;
  color: rgba(0, 255, 170, 0.55);
  font-family: "Consolas", "JetBrains Mono", monospace;
}
.kebab-item {
  display: flex; align-items: center; gap: 10px;
  width: 100%; padding: 9px 12px;
  background: transparent; border: none; border-radius: 6px;
  color: #d9d9d9; font-size: 13px; text-align: left; cursor: pointer;
  font-family: inherit;
}
.kebab-item:hover { background: rgba(0, 255, 170, 0.09); color: #fff; }
.kebab-item .ki { font-size: 14px; width: 18px; text-align: center; flex-shrink: 0; }
.kebab-item .kt { flex: 1; }
.kebab-item .kk {
  font-size: var(--fs-12); color: rgba(255, 255, 255, 0.35);
  font-family: "Consolas", monospace; letter-spacing: 0.5px;
}
</style>
