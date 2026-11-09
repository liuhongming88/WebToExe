<script setup lang="ts">
import { computed } from "vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";
import { useThemeStore } from "../../stores/theme";

const kid = useKidmodeStore();
const dev = useDevmodeStore();
const theme = useThemeStore();

type ModeKey = "kid" | "pro" | "dev";

/** 当前模式：儿童 > 开发者 > 专业（专业即正常模式） */
const current = computed<ModeKey>(() => (kid.enabled ? "kid" : dev.enabled ? "dev" : "pro"));
const index = computed(() => ({ kid: 0, pro: 1, dev: 2 })[current.value]);

const MODES: Array<{ key: ModeKey; label: string; tip: string }> = [
  { key: "kid", label: "👦 儿童", tip: "儿童模式：极简界面" },
  { key: "pro", label: "🛠 专业", tip: "专业模式：网页 RPA 工作台" },
  { key: "dev", label: "🚀 开发", tip: "开发模式：纯 API 终端，不碰网页桥接" },
];

/**
 * 三模式互斥切换（逻辑与原先顶栏 / 左栏完全一致，仅 UI 换成滑动分段控制器）。
 */
function select(target: ModeKey) {
  if (target !== "dev" && dev.enabled) dev.setEnabled(false);
  if (target !== "kid" && kid.enabled) void kid.toggle();
  if (target === "kid" && !kid.enabled) void kid.toggle();
  if (target === "dev" && !dev.enabled) dev.setEnabled(true);
}
</script>

<template>
  <div
    class="seg"
    :class="{ light: !theme.isDark && current !== 'dev', kid: current === 'kid' }"
    role="tablist"
    aria-label="模式切换"
  >
    <!-- 滑动背景：0.2s transform 平滑切换 -->
    <span class="thumb" :style="{ transform: `translateX(${index * 100}%)` }" aria-hidden="true" />
    <button
      v-for="m in MODES"
      :key="m.key"
      class="seg-item"
      :class="{ on: current === m.key }"
      role="tab"
      :aria-selected="current === m.key"
      :title="m.tip"
      @click.stop="select(m.key)"
    >
      <span>{{ m.label }}</span>
    </button>
  </div>
  <!-- 开发者模式：强制降级开关（无大模型也能编译通过 + UI 完整） -->
  <label v-if="current === 'dev'" class="degrade-toggle" :class="{ light: !theme.isDark }">
    <input
      type="checkbox"
      :checked="dev.forceDegrade"
      @change="dev.setForceDegrade(($event.target as HTMLInputElement).checked)"
    />
    <span>强制降级（无大模型也能编译通过 + UI 完整）</span>
  </label>
</template>

<style scoped>
.seg {
  position: relative;
  display: flex; align-items: stretch;
  padding: 3px; border-radius: 10px;
  background: #1e1e24;
  user-select: none;
}
.thumb {
  position: absolute; top: 3px; bottom: 3px; left: 3px;
  width: calc((100% - 6px) / 3);
  border-radius: 8px; background: #333333;
  transition: transform 0.2s ease;
  pointer-events: none;
}
.seg-item {
  position: relative; z-index: 1;
  flex: 1; min-width: 0;
  display: flex; align-items: center; justify-content: center; gap: 5px;
  padding: 6px 8px;
  border: none; border-radius: 8px; background: transparent;
  color: #8a8a93; font-family: inherit; font-size: 12px; font-weight: 600;
  white-space: nowrap; cursor: pointer;
  transition: color 0.2s ease;
}
.seg-item:hover:not(.on) { color: #b9bac2; }
.seg-item.on { color: #f2f3f5; }
/* 左栏拖到极窄时优雅收缩，不撑破外框 */
.seg-item > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* 强制降级开关：仅开发者模式显示 */
.degrade-toggle {
  display: flex; align-items: center; gap: 6px;
  margin-top: 8px; padding: 5px 9px;
  border-radius: 8px;
  background: rgba(30, 30, 36, 0.55);
  color: #b9bac2; font-size: 11px; line-height: 1.3;
  cursor: pointer; user-select: none;
}
.degrade-toggle input { accent-color: #6c7cff; cursor: pointer; }
.degrade-toggle.light { background: #eef0f4; color: #5a6068; }

/* 浅色主题：分段控制器跟随全局浅色底，避免在浅色界面里突兀地留一块深色药丸 */
.seg.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
.seg.light .thumb { background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14); }
.seg.light .seg-item { color: #6b7078; }
.seg.light .seg-item:hover:not(.on) { color: #3a404a; }
.seg.light .seg-item.on { color: #1d1e20; }

/* 儿童模式：浅色药丸（奶油底 + 白滑块），与儿童顶栏的暖白背景融为一体（覆盖浅色主题的冷灰） */
.seg.kid { background: #f3eee3; box-shadow: inset 0 0 0 1px #e6ddcc; }
.seg.kid .thumb { background: #ffffff; box-shadow: 0 1px 4px rgba(120, 100, 60, 0.18); }
.seg.kid .seg-item { color: #8c8475; }
.seg.kid .seg-item:hover:not(.on) { color: #5f594e; }
.seg.kid .seg-item.on { color: #2c2620; }
</style>
