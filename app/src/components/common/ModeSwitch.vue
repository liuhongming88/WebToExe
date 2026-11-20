<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";

const kid = useKidmodeStore();
const dev = useDevmodeStore();

withDefaults(
  defineProps<{ tone?: "auto" | "dark" | "light"; variant?: "tri" | "single" }>(),
  { tone: "auto", variant: "tri" },
);

type ModeKey = "kid" | "pro" | "dev";

/** 当前模式：儿童 > 开发者 > 专业（专业即正常模式） */
const current = computed<ModeKey>(() => (kid.enabled ? "kid" : dev.enabled ? "dev" : "pro"));

// ---------- 两态分段（variant="tri" 保留旧属性名，儿童页 / 开发者终端用） ----------
// 专业模式是默认工作台，不再作为可选项露出；返回专业由单图标按钮 / 顶栏胶囊承担。
const index = computed(() => (current.value === "kid" ? 0 : current.value === "dev" ? 1 : -1));
const MODES: Array<{ key: ModeKey; icon: string; label: string; tip: string }> = [
  { key: "kid", icon: "👦", label: "儿童", tip: "儿童模式：极简界面" },
  { key: "dev", icon: "🚀", label: "开发者", tip: "开发者模式：纯 API 终端，不碰网页桥接" },
];

// ---------- 单图标循环（variant="single"，浮动坞用） ----------
/** 点击目标：儿童/开发者 → 专业；专业 → 儿童（默认）或开发者（悬停显示🚀时） */
const target = computed<ModeKey>(() => {
  if (current.value === "pro") return hoverOn.value && hoverAlt.value ? "dev" : "kid";
  return "pro";
});
/** 按钮图标：专业显示「儿童」（悬停交替儿童↔开发者）；儿童/开发者显示「专业」 */
const icon = computed<string>(() => (current.value === "pro" ? "👦" : "🛠"));
const tip = computed(() => `切换模式（下一个：${MODES.find((m) => m.key === target.value)?.label ?? ""}）`);
/** 专业模式悬停：图标在「儿童 ↔ 开发者」间自动交替 */
const hoverOn = ref(false);
const hoverAlt = ref(false);
let altTimer: ReturnType<typeof setInterval> | null = null;
function onEnter() {
  if (current.value !== "pro") return;
  hoverOn.value = true;
  hoverAlt.value = false;
  altTimer = setInterval(() => {
    hoverAlt.value = !hoverAlt.value;
  }, 1100);
}
function onLeave() {
  hoverOn.value = false;
  hoverAlt.value = false;
  if (altTimer) {
    clearInterval(altTimer);
    altTimer = null;
  }
}
onBeforeUnmount(() => {
  if (altTimer) clearInterval(altTimer);
});

/** 三模式互斥切换（逻辑与原先完全一致） */
function select(target: ModeKey) {
  if (target !== "dev" && dev.enabled) dev.setEnabled(false);
  if (target !== "kid" && kid.enabled) void kid.toggle();
  if (target === "kid" && !kid.enabled) void kid.toggle();
  if (target === "dev" && !dev.enabled) dev.setEnabled(true);
}
/** 单按钮点击：儿童/开发者回专业；专业默认切儿童、悬停显示🚀时切开发者 */
function cycle() {
  select(target.value);
}
</script>

<template>
  <!-- 单图标版：一次只显示一个图标，点击三态循环；专业模式悬停自动交替儿童/开发者 -->
  <button
    v-if="variant === 'single'"
    class="one"
    :class="tone"
    role="tab"
    :aria-label="tip"
    :title="tip"
    @click.stop="cycle()"
    @mouseenter="onEnter"
    @mouseleave="onLeave"
  >
    <span v-if="current === 'pro' && hoverOn" class="alt">{{ hoverAlt ? "🚀" : "👦" }}</span>
    <span v-else>{{ icon }}</span>
  </button>

  <!-- 两态分段版：儿童 / 开发者（专业为默认工作台，不再作为可选项；儿童页、开发者终端） -->
  <div v-else class="seg" :class="tone" role="tablist" aria-label="模式切换">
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
/* ===== 单图标循环版（浮动坞） ===== */
.one {
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  width: 32px; height: 32px; padding: 0;
  border: none; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  font-size: 16px; line-height: 1; cursor: pointer;
  user-select: none;
  /* 过渡节奏放慢一倍（0.15/0.12/0.2 → 0.3/0.24/0.4），悬停不再抢眼 */
  transition: opacity 0.3s ease, transform 0.24s ease, background 0.4s ease;
}
.one:hover { transform: scale(1.08); }
.one:active { transform: scale(0.94); }
.one .alt { display: inline-block; }

.one.dark { background: rgba(255, 255, 255, 0.07); }
.one.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"]) .one.auto {
  background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4;
}

/* ===== 三态分段版 ===== */
.seg {
  position: relative;
  display: inline-flex; align-items: stretch; flex-shrink: 0;
  padding: 2px; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  user-select: none;
}
.thumb {
  position: absolute; top: 2px; bottom: 2px; left: 2px;
  width: calc((100% - 4px) / 2);
  border-radius: 7px; background: rgba(255, 255, 255, 0.16);
  transition: transform 0.4s ease;
  pointer-events: none;
}
.seg-item {
  position: relative; z-index: 1;
  width: 30px; height: 26px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 7px; background: transparent;
  color: #9aa0ab; font-size: 13px; line-height: 1;
  cursor: pointer; opacity: 0.62;
  transition: opacity 0.3s ease, color 0.3s ease, transform 0.24s ease;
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
