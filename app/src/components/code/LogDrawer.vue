<script setup lang="ts">
// 右栏底部执行日志抽屉：默认折叠只留状态栏，点击或向上拖拽展开（默认占右栏 40% 高度）。
import { computed, ref } from "vue";
import ConsolePanel from "../chat/ConsolePanel.vue";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useLogStore } from "../../stores/log";

const agent = useAgentStore();
const build = useBuildStore();
const log = useLogStore();

const open = ref(false);
const dragH = ref<number | null>(null);
const dragging = ref(false);
const root = ref<HTMLElement | null>(null);

const collapsedH = 48;
const heightStyle = computed(() => {
  if (dragH.value !== null) return `${dragH.value}px`;
  return open.value ? "40%" : `${collapsedH}px`;
});
const transition = computed(() => (dragging.value ? "none" : "height 0.25s ease"));

function toggle() {
  dragH.value = null;
  open.value = !open.value;
}

function onGripDown(e: PointerEvent) {
  e.preventDefault();
  const el = root.value;
  const parent = el?.parentElement;
  if (!el || !parent) return;
  dragging.value = true;
  open.value = true;
  const parentRect = parent.getBoundingClientRect();
  const maxH = parentRect.height * 0.8;
  const move = (ev: PointerEvent) => {
    const h = parentRect.bottom - ev.clientY;
    dragH.value = Math.max(collapsedH, Math.min(maxH, h));
  };
  const up = () => {
    dragging.value = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    // 拖到接近折叠高度则视为收起
    if (dragH.value !== null && dragH.value <= collapsedH + 6) {
      open.value = false;
      dragH.value = null;
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

const statusText = computed(() => build.busy ? "编译进行中…" : (agent.status || "待命"));
const busy = computed(() => agent.auto || build.busy);
</script>

<template>
  <div ref="root" class="log-drawer" :class="{ open, dragging }" :style="{ height: heightStyle, transition }">
    <!-- 状态栏：点击展开/收起，左侧 grip 可拖拽调高 -->
    <div class="ld-bar" @click="toggle">
      <span class="ld-grip" title="向上拖拽调整高度" @click.stop @pointerdown="onGripDown">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><circle cx="9" cy="8" r="1.4"/><circle cx="15" cy="8" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="16" r="1.4"/><circle cx="15" cy="16" r="1.4"/></svg>
      </span>
      <span class="ld-dot" :class="{ busy }"></span>
      <span class="ld-status">{{ statusText }}</span>
      <span v-if="log.entries.length" class="ld-count">{{ log.entries.length }}</span>
      <span class="ld-chevron" :class="{ open }">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>
      </span>
    </div>
    <!-- 日志主体：折叠时裁掉，展开时滚动 -->
    <div class="ld-body">
      <ConsolePanel />
    </div>
  </div>
</template>

<style scoped>
.log-drawer {
  flex-shrink: 0; display: flex; flex-direction: column;
  min-height: 48px; overflow: hidden;
  border-top: 1px solid var(--border-color);
  background: var(--bg-base);
}
/* 折叠条：与左栏底部、中栏控制坞同高（48px）同底色（--bg-base），三条底栏横向平齐 */
.ld-bar {
  flex-shrink: 0; height: 48px; display: flex; align-items: center; gap: 8px;
  padding: 0 10px; cursor: pointer; user-select: none;
  background: var(--bg-base);
}
.ld-bar:hover { background: var(--bg-panel); }
.ld-grip { display: flex; align-items: center; color: var(--text-muted); cursor: ns-resize; padding: 2px; }
.ld-grip:hover { color: var(--accent); }
.ld-dot { width: 7px; height: 7px; border-radius: 50%; background: #4ec9b0; flex-shrink: 0; }
.ld-dot.busy { background: #e8b34b; animation: ld-blink 1s ease-in-out infinite; }
@keyframes ld-blink { 50% { opacity: 0.3; } }
.ld-status { flex: 1; min-width: 0; font-size: 11.5px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ld-count { font-size: 10px; color: var(--text-muted); background: var(--bg-base); border-radius: 999px; padding: 1px 7px; flex-shrink: 0; }
/* 方向箭头：折叠时 ∧（朝上提示可展开），展开时 ∨；亮蓝色，一眼可见 */
.ld-chevron { display: flex; color: var(--accent); transition: transform 0.25s ease; transform: rotate(0deg); }
.ld-chevron.open { transform: rotate(180deg); }
.ld-body { flex: 1; min-height: 0; overflow: hidden; }
.log-drawer:not(.open) .ld-body { visibility: hidden; }
</style>