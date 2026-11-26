<script setup lang="ts">
// 右栏底部执行日志抽屉：默认折叠只留状态栏，点击或向上拖拽展开（默认占右栏 40% 高度）。
import { computed, ref } from "vue";
import ConsolePanel from "../chat/ConsolePanel.vue";
import { useAgentStore } from "../../stores/agent";
import { useBuildStore } from "../../stores/build";
import { useLayoutStore } from "../../stores/layout";
import { useLogStore } from "../../stores/log";
import { LOG_DRAWER_COLLAPSED_H, logDrawerHeight } from "../../utils/logDrawerHeight";

const agent = useAgentStore();
const build = useBuildStore();
const layout = useLayoutStore();
const log = useLogStore();

const open = ref(false);
const dragH = ref<number | null>(null);
const dragging = ref(false);
const root = ref<HTMLElement | null>(null);

const collapsedH = LOG_DRAWER_COLLAPSED_H;
// 高度规则见 utils/logDrawerHeight.ts：代码预览隐藏时日志吃满右栏，不再停在 40% 留下大片空黑。
// layout.showCode 是响应式的：用户在左栏开关「代码预览」，这里立即重算，无需手动重开抽屉。
const heightStyle = computed(() =>
  logDrawerHeight({ dragH: dragH.value, open: open.value, showCode: layout.showCode, collapsedH }),
);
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
/* 状态点：只有「运行中」才发光（发光蓝 + 呼吸），待命/编译之外一律中性灰，避免多处抢焦点 */
.ld-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--t3); flex-shrink: 0; }
.ld-dot.busy { background: var(--c-glow); box-shadow: var(--glow-md); animation: ld-blink 1.4s ease-in-out infinite; }
@keyframes ld-blink { 50% { opacity: 0.35; } }
.ld-status { flex: 1; min-width: 0; font-size: 12px; color: var(--t2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ld-count { font-family: var(--font-mono); font-size: var(--fs-12); color: var(--t2); background: var(--surface-2); border: 1px solid var(--line); border-radius: var(--r-sm); padding: 0 6px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
/* 方向箭头：折叠时 ∧（朝上提示可展开），展开时 ∨；跟随强调色 */
.ld-chevron { display: flex; color: var(--t2); transition: transform 0.25s ease, color var(--dur) ease; transform: rotate(0deg); }
.ld-bar:hover .ld-chevron { color: var(--accent); }
.ld-chevron.open { transform: rotate(180deg); }
.ld-body { flex: 1; min-height: 0; overflow: hidden; }
.log-drawer:not(.open) .ld-body { visibility: hidden; }
</style>