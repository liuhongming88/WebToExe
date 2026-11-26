<script setup lang="ts">
import { computed } from "vue";
import LineIcon from "./LineIcon.vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";

const kid = useKidmodeStore();
const dev = useDevmodeStore();

withDefaults(
  defineProps<{ tone?: "auto" | "dark" | "light"; variant?: "tri" | "single" }>(),
  { tone: "auto", variant: "tri" },
);

/**
 * 只有儿童一个档：专业模式取消，开发者终端是默认工作台。
 * 这颗按钮只负责「开/关儿童模式」——关掉就回开发者终端，不再有第三态。
 */
const kidOn = computed(() => kid.enabled);
const tip = computed(() =>
  kidOn.value
    ? "儿童模式：点一下关闭，回开发者终端"
    : "儿童模式：点一下开启（一键变简，生成直走内置免费池）",
);

/** 开：先退掉开发者终端再进儿童；关：回开发者终端（终端才是默认工作台） */
function toggleKid() {
  if (kid.enabled) {
    void kid.toggle();
    // 儿童关掉后必须落回终端，不能掉进「专业模式」那张空壳工作台
    if (!dev.enabled) dev.setEnabled(true);
    return;
  }
  if (dev.enabled) dev.setEnabled(false);
  void kid.toggle();
}
</script>

<template>
  <!-- 单图标版（标题栏）：线性轮廓的儿童头像，配色跟随所在工具栏——
       与旁边的手机 / 网页 AI 图标同一套观感，不再用彩色 emoji -->
  <button
    v-if="variant === 'single'"
    class="one"
    :class="[tone, { on: kidOn }]"
    role="tab"
    :aria-selected="kidOn"
    :aria-label="tip"
    :title="tip"
    @click.stop="toggleKid()"
  >
    <LineIcon name="kid" :size="15" />
  </button>

  <!-- 分段版（儿童页内）：同样只有儿童一档，亮起表示当前就在儿童模式 -->
  <div v-else class="seg" :class="tone" role="tablist" aria-label="模式切换">
    <button
      class="seg-item"
      :class="{ on: kidOn }"
      role="tab"
      :aria-selected="kidOn"
      aria-label="儿童"
      :title="tip"
      @click.stop="toggleKid()"
    >
      <span aria-hidden="true">👦</span>
      <span class="sr">儿童</span>
    </button>
  </div>
</template>

<style scoped>
/* ===== 单图标版（浮动坞 / 终端工具栏） ===== */
.one {
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  width: 32px; height: 32px; padding: 0;
  border: none; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  font-size: 16px; line-height: 1; cursor: pointer;
  user-select: none;
  transition: opacity 0.3s ease, transform 0.24s ease, background 0.4s ease;
}
.one:hover { transform: scale(1.08); }
.one:active { transform: scale(0.94); }
.one.dark { background: rgba(255, 255, 255, 0.07); }
.one.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"]) .one.auto {
  background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4;
}
/* 儿童模式开启时点亮描边，一眼看出当前在哪一档 */
.one.on { box-shadow: inset 0 0 0 1px rgba(91, 157, 255, 0.65); }

/* ===== 分段版（儿童页内）===== */
.seg {
  position: relative;
  display: inline-flex; align-items: stretch; flex-shrink: 0;
  padding: 2px; border-radius: 9px;
  background: rgba(0, 0, 0, 0.22);
  user-select: none;
}
.seg-item {
  position: relative; z-index: 1;
  width: 30px; height: 26px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: none; border-radius: 7px; background: transparent;
  color: #9aa0ab; font-size: 13px; line-height: 1;
  cursor: pointer; opacity: 0.75;
  transition: opacity 0.3s ease, color 0.3s ease, transform 0.24s ease, background 0.3s ease;
}
.seg-item:hover { opacity: 0.95; }
.seg-item:active { transform: scale(0.94); }
.seg-item.on { opacity: 1; background: rgba(255, 255, 255, 0.16); }
.seg.dark { background: rgba(255, 255, 255, 0.07); }
.seg.dark .seg-item { color: #c9d1d9; }
.seg.light { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
.seg.light .seg-item { color: #6b7078; }
.seg.light .seg-item.on { background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14); }
:global(:root[data-theme="light"]) .seg.auto { background: #eef0f4; box-shadow: inset 0 0 0 1px #d9dde4; }
:global(:root[data-theme="light"]) .seg.auto .seg-item { color: #6b7078; }
:global(:root[data-theme="light"]) .seg.auto .seg-item.on {
  background: #ffffff; box-shadow: 0 1px 4px rgba(24, 32, 48, 0.14);
}

.sr {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap;
}
</style>
