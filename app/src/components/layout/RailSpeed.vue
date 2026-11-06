<script setup lang="ts">
// 左侧工具栏底部：发送节奏（极速 / 正常 / 慢速演示）
import { onMounted, onUnmounted, ref } from "vue";
import { useLogStore } from "../../stores/log";
import { useWebchatStore } from "../../stores/webchat";

const log = useLogStore();
const webchat = useWebchatStore();

const open = ref(false);

const SPEED_META = {
  fast: { label: "极速", tip: "不添加任何延时（原有行为），发送最快" },
  normal: { label: "正常", tip: "模拟人类：注入后停顿 0.8~1.5 秒再点击，点击后再停 0.5 秒" },
  slow: { label: "慢速演示", tip: "每步间隔约 2 秒，适合录视频时看清全过程" },
} as const;
const SPEED_KEYS: Array<keyof typeof SPEED_META> = ["fast", "normal", "slow"];

function close() {
  open.value = false;
}

async function choose(mode: keyof typeof SPEED_META) {
  close();
  if (webchat.speedMode === mode) return;
  await webchat.setSpeedMode(mode);
  log.push("SYS", `发送节奏已切换：${SPEED_META[mode].label}`, "ok");
}

onMounted(() => document.addEventListener("click", close));
onUnmounted(() => document.removeEventListener("click", close));
</script>

<template>
  <div class="wrap">
    <button
      class="act"
      :class="{ open }"
      :title="`发送节奏：${SPEED_META[webchat.speedMode].label}（${SPEED_META[webchat.speedMode].tip}）`"
      @click.stop="open = !open"
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
      <span class="txt">发送节奏</span>
    </button>
    <div v-if="open" class="menu" @click.stop>
      <div class="head">发送节奏（拟人化延时）</div>
      <button
        v-for="k in SPEED_KEYS"
        :key="k"
        class="item"
        :class="{ active: webchat.speedMode === k }"
        :title="SPEED_META[k].tip"
        @click="choose(k)"
      >
        {{ webchat.speedMode === k ? "✓ " : "" }}{{ SPEED_META[k].label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.wrap { position: relative; }
.act {
  width: 100%; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px; border: none; border-radius: 8px;
  background: transparent; color: var(--text-main);
  font-size: 14px; font-weight: 600; text-align: left; white-space: nowrap;
  cursor: pointer; transition: background 0.15s, color 0.15s;
}
.act svg { flex-shrink: 0; }
.act .txt { overflow: hidden; text-overflow: ellipsis; }
.act:hover { background: var(--bg-elevated); color: var(--text-main); }
.act.open { background: var(--bg-elevated); color: var(--accent); }
.menu {
  position: absolute; left: calc(100% + 6px); bottom: 0; z-index: 70;
  min-width: 190px; display: flex; flex-direction: column; gap: 1px;
  padding: 4px; background: var(--bg-elevated);
  border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.item:hover { background: var(--bg-panel); color: #fff; }
.item.active { background: rgba(110, 168, 254, 0.12); }
.head { padding: 5px 10px 7px; font-size: 11px; color: var(--text-muted); }
</style>
