<script setup lang="ts">
import { computed } from "vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";

const kid = useKidmodeStore();
const dev = useDevmodeStore();

withDefaults(defineProps<{ tone?: "auto" | "dark" | "light" }>(), { tone: "auto" });

type ModeKey = "kid" | "pro" | "dev";

/** 当前模式：儿童 > 开发者 > 专业（专业即正常模式） */
const current = computed<ModeKey>(() => (kid.enabled ? "kid" : dev.enabled ? "dev" : "pro"));
const index = computed(() => ({ kid: 0, pro: 1, dev: 2 })[current.value]);

const MODES: Array<{ key: ModeKey; icon: string; label: string; tip: string }> = [
  { key: "kid", icon: "👦", label: "儿童", tip: "儿童模式：极简界面" },
  { key: "pro", icon: "🛠", label: "专业", tip: "专业模式：网页 RPA 工作台" },
  { key: "dev", icon: "🚀", label: "开发者", tip: "开发者模式：纯 API 终端，不碰网页桥接" },
];

/**
 * 三模式互斥切换（逻辑与原先完全一致，仅 UI 换成极简图标分段控制器）。
 */
function select(target: ModeKey) {
  if (target !== "dev" && dev.enabled) dev.setEnabled(false);
  if (target !== "kid" && kid.enabled) void kid.toggle();
  if (target === "kid" && !kid.enabled) void kid.toggle();
  if (target === "dev" && !dev.enabled) dev.setEnabled(true);
}
</script>

<template>
  <div class="seg" :class="tone" role="tablist" aria-label="模式切换">
    <span class="thumb" :style="{ transform: `translateX(${index * 100}%)` }" aria-hidden="true" />
    <button
      v-for="m in MODES"
      :key="m.key"
      class="seg-item"
      :class="{ on: current === m.key }"
      role="tab"
      :aria-selected="current === m.key"
      :aria-label="m.label"
      :title="m.tip"
      @click.stop="select(m.key)"
    >
      <span aria-hidden="true">{{ m.icon }}</span>
      <span class="sr">{{ m.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.seg {
  position: relative;
  display: inline-flex; align-items: stretch; flex-shrink: 0;
  padding: 2px; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  user-select: none;
}
.thumb {
  position: absolute; top: 2px; bottom: 2px; left: 2px;
  width: calc((100% - 4px) / 3);
  border-radius: 7px; background: rgba(255, 255, 255, 0.16);
  transition: transform 0.2s ease;
  pointer-events: none;
}
.seg-item {
  position: relative; z-index: 1;
  width: 30px; height: 26px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 7px; background: transparent;
  color: #9aa0ab; font-size: 13px; line-height: 1;
  cursor: pointer; opacity: 0.62;
  transition: opacity 0.15s ease, color 0.15s ease, transform 0.12s ease;
}
.seg-item:hover { opacity: 0.9; }
.seg-item:active { transform: scale(0.94); }
.seg-item.on { opacity: 1; }

/* 深色底（开发者终端） */
.seg.dark { background: rgba(255, 255, 255, 0.07); }
.seg.dark .thumb { background: rgba(255, 255, 255, 0.18); }
.seg.dark .seg-item { color: #c9d1d9; }

/* 浅色底（儿童模式） */
.seg.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
.seg.light .thumb { background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14); }
.seg.light .seg-item { color: #6b7078; }

/* 自动跟随全局主题 */
:global(:root[data-theme="light"]) .seg.auto { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"]) .seg.auto .thumb {
  background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14);
}
:global(:root[data-theme="light"]) .seg.auto .seg-item { color: #6b7078; }

.sr {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap;
}
</style>
