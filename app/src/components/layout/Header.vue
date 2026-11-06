<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { RouterLink } from "vue-router";
import { useKidmodeStore } from "../../stores/kidmode";
import { useLogStore } from "../../stores/log";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";

const theme = useThemeStore();
const webchat = useWebchatStore();
const log = useLogStore();
const kid = useKidmodeStore();

/** 「🚶 速度」下拉：拟人化发送节奏 */
const speedOpen = ref(false);

const SPEED_META = {
  fast: { icon: "⚡", label: "极速", tip: "不添加任何延时（原有行为），发送最快" },
  normal: { icon: "🚶", label: "正常", tip: "模拟人类：注入后停顿 0.8~1.5 秒再点击，点击后再停 0.5 秒" },
  slow: { icon: "🐢", label: "慢速演示", tip: "每步间隔约 2 秒，适合录视频时看清全过程" },
} as const;

const SPEED_KEYS: Array<keyof typeof SPEED_META> = ["fast", "normal", "slow"];

async function chooseSpeed(mode: keyof typeof SPEED_META) {
  speedOpen.value = false;
  if (webchat.speedMode === mode) return;
  await webchat.setSpeedMode(mode);
  log.push("SYS", `发送节奏已切换：${SPEED_META[mode].icon} ${SPEED_META[mode].label}`, "ok");
}

function onDocClick() {
  speedOpen.value = false;
}

/** 顶栏下拉会压到右侧网页原生图层：打开时临时隐藏网页 */
watch(speedOpen, (open) => {
  void webchat.setOverlay(open);
});

onMounted(() => document.addEventListener("click", onDocClick));
onUnmounted(() => document.removeEventListener("click", onDocClick));
</script>

<template>
  <header class="header">
    <div class="brand" title="WebToExe 儿童软件工厂">
      <span class="tag">儿童软件工厂</span>
    </div>

    <div class="actions">
      <button
        class="btn kid-toggle"
        :class="{ on: kid.enabled }"
        :title="kid.enabled ? '切换到专业模式，进入完整工作台' : '进入儿童模式（极简界面）'"
        @click="kid.toggle()"
      >
        {{ kid.enabled ? "🧑‍💻 专业模式" : "👦 儿童模式" }}
      </button>
      <span class="more-wrap">
        <button
          class="icon-btn speed"
          :class="{ open: speedOpen }"
          :aria-expanded="speedOpen"
          aria-haspopup="menu"
          :title="`发送节奏：${SPEED_META[webchat.speedMode].label}（${SPEED_META[webchat.speedMode].tip}）`"
          @click.stop="speedOpen = !speedOpen"
        >
          {{ SPEED_META[webchat.speedMode].icon }}
        </button>
        <div v-if="speedOpen" class="menu speed-menu" role="menu" @click.stop>
          <div class="speed-head">发送节奏（拟人化延时）</div>
          <button
            v-for="k in SPEED_KEYS"
            :key="k"
            class="menu-item skill-item"
            role="menuitem"
            :class="{ active: webchat.speedMode === k }"
            :title="SPEED_META[k].tip"
            @click="chooseSpeed(k)"
          >
            <span class="sk-check">{{ webchat.speedMode === k ? "✓" : "" }}</span>
            <span class="sk-title">{{ SPEED_META[k].icon }} {{ SPEED_META[k].label }}</span>
          </button>
        </div>
      </span>
      <button
        class="icon-btn theme"
        disabled
        title="儿童模式已锁定浅色主题"
        aria-label="儿童模式已锁定浅色主题"
      >
        {{ theme.toggleIcon }}
      </button>
      <RouterLink to="/settings" class="gear" title="设置">⚙</RouterLink>
    </div>
  </header>
</template>

<style scoped>
.header {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 12px;
  flex-wrap: nowrap;
  min-height: 48px; height: auto;
  padding: 6px 16px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-color);
}
.brand { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.tag {
  font-size: 16px;
  font-weight: 800;
  letter-spacing: 0.5px;
  line-height: 1.2;
  background: linear-gradient(135deg, #ff8fb5, #a78bfa 55%, #6ea8fe);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
  white-space: nowrap;
}
.btn {
  background: transparent; border: 1px solid var(--border-color);
  color: var(--text-main); padding: 7px 14px; border-radius: 5px;
  cursor: pointer; font-size: 13px; flex-shrink: 0;
}
.btn:hover:not(:disabled) { border-color: var(--accent); color: #fff; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.more-wrap { position: relative; display: inline-flex; flex-shrink: 0; }
.menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 60;
  min-width: 168px; display: flex; flex-direction: column; gap: 1px; padding: 4px;
  background: var(--bg-elevated); border: 1px solid var(--border-color); border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.menu-item {
  text-align: left; white-space: nowrap; font-size: 12.5px; padding: 8px 10px;
  border: none; border-radius: 4px; background: transparent; color: var(--text-main); cursor: pointer;
}
.menu-item:hover:not(:disabled) { background: var(--bg-panel); color: #fff; }
.menu-item:disabled { opacity: 0.45; cursor: not-allowed; }
.actions {
  display: flex; align-items: center; gap: 8px;
  flex-wrap: wrap; flex-shrink: 0; margin-left: auto;
}
/* 👦 儿童模式开关：亮粉色胶囊，开启时高亮 */
.kid-toggle {
  border-radius: 999px; font-weight: 700;
  border-color: #ff8fb5; color: #e64980;
}
.kid-toggle:hover:not(:disabled) { border-color: #ff6b9d; color: #ff6b9d !important; }
.kid-toggle.on {
  background: linear-gradient(135deg, #ff8fb5, #ff6b9d);
  border-color: transparent; color: #fff;
}
.kid-toggle.on:hover { color: #fff !important; }
.gear { text-decoration: none; font-size: 16px; color: var(--text-muted); }
.gear:hover { color: #fff; }
.icon-btn {
  width: 28px; height: 28px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 15px; line-height: 1;
  border: 1px solid transparent; border-radius: 4px;
  background: transparent; color: var(--text-main); cursor: pointer;
}
.icon-btn:hover { border-color: var(--border-color); background: var(--bg-elevated); }
.icon-btn.open { border-color: var(--accent); background: var(--bg-elevated); }
/* 儿童模式锁定主题：按钮置灰且不响应悬停 */
.icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.icon-btn:disabled:hover { border-color: transparent; background: transparent; }
/* 发送节奏下拉：标题 + 三档选项 */
.speed-menu { right: 0; min-width: 210px; max-width: 260px; }
.speed-head { padding: 5px 10px 7px; font-size: 11px; color: var(--text-muted); }
.skill-item { display: flex; align-items: center; gap: 8px; }
.skill-item.active { background: rgba(110, 168, 254, 0.12); }
.sk-check { width: 14px; flex-shrink: 0; color: var(--accent); font-weight: 700; }
.sk-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
