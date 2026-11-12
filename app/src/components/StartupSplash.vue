<template>
  <transition name="fade">
    <div v-if="visible" class="splash-screen" @click="finishSplash">
      <!-- 背景极光光晕 -->
      <div class="aurora-bg"></div>

      <!-- CRT 扫描线滤镜 -->
      <div class="scanlines"></div>

      <div class="terminal-container">
        <!-- 炫酷发光艺术字 -->
        <pre class="ascii-art" :class="{ 'glitch-active': isGlitching }">{{ displayText }}<span class="cursor">█</span></pre>

        <!-- 底部终端加载日志 -->
        <div class="boot-log">
          <div v-for="(log, index) in logs" :key="index" class="log-line">
            <span class="log-time">[{{ log.time }}]</span> {{ log.text }}
          </div>
        </div>
      </div>

      <div class="skip-hint">Click anywhere to skip_</div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";

const emit = defineEmits<{ (e: "finished"): void }>();
const visible = ref(true);
const isGlitching = ref(false);

const artLines = [
  " _       __     __  ______      __  __          ",
  "| |     / /__  / /_/_  __/___  / / / /____  _  __",
  "| | /| / / _ \\/ __ \\/ / / __ \\/ /_/ / __ \\| |/_/",
  "| |/ |/ /  __/ /_/ / / / /_/ / __  / /_/ />  <  ",
  "|__/|__/\\___/_.___/_/  \\____/_/ /_/\\____/_/|_|  ",
  "      由 liuhongming88 独立开发",
];

const fullText = artLines.join("\n");
const displayText = ref("");
let typeTimer: ReturnType<typeof setInterval> | null = null;
let logTimer: ReturnType<typeof setInterval> | null = null;
let currentIndex = 0;

/** 终端日志行：push 时固定时间戳，避免 v-for 重渲染导致全部漂移为"当前时间" */
interface BootLog {
  text: string;
  time: string;
}
const logs = ref<BootLog[]>([]);
const bootSteps = [
  "Initializing WebToExe Core...",
  "Loading Rust Compiler Engine...",
  "Connecting to AI Brain Gateway...",
  "Injecting V6.3.0 Plugins...",
  "System Ready. Welcome back, Creator.",
];

const getTime = () => {
  const d = new Date();
  return `${d.getHours().toString().padStart(2, "0")}:${d
    .getMinutes()
    .toString()
    .padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`;
};

let logIndex = 0;

onMounted(() => {
  // 打字机效果
  typeTimer = setInterval(() => {
    if (currentIndex < fullText.length) {
      displayText.value += fullText[currentIndex];
      currentIndex++;

      // 随机触发一下故障闪烁效果
      if (Math.random() > 0.95) {
        isGlitching.value = true;
        setTimeout(() => (isGlitching.value = false), 100);
      }
    } else {
      if (typeTimer) clearInterval(typeTimer);
      typeTimer = null;
      // 等待所有日志打完后再结束
      setTimeout(finishSplash, 2000);
    }
  }, 10);

  // 模拟终端加载日志
  logTimer = setInterval(() => {
    if (logIndex < bootSteps.length) {
      logs.value.push({ text: bootSteps[logIndex], time: getTime() });
      logIndex++;
    } else {
      if (logTimer) clearInterval(logTimer);
      logTimer = null;
    }
  }, 400);
});

const finishSplash = () => {
  if (!visible.value) return;
  if (typeTimer) {
    clearInterval(typeTimer);
    typeTimer = null;
  }
  if (logTimer) {
    clearInterval(logTimer);
    logTimer = null;
  }
  visible.value = false;
  emit("finished");
};

onUnmounted(() => {
  if (typeTimer) clearInterval(typeTimer);
  if (logTimer) clearInterval(logTimer);
});
</script>

<style scoped>
.splash-screen {
  position: fixed;
  inset: 0;
  z-index: 99999;
  background-color: #030303;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  cursor: pointer;
  overflow: hidden;
}

/* 背景赛博极光 */
.aurora-bg {
  position: absolute;
  width: 800px;
  height: 800px;
  background: radial-gradient(
    circle,
    rgba(0, 255, 255, 0.15) 0%,
    rgba(255, 0, 255, 0.1) 40%,
    transparent 70%
  );
  filter: blur(80px);
  animation: pulse 4s ease-in-out infinite alternate;
  z-index: 1;
}

/* CRT 显示器扫描线 */
.scanlines {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to bottom,
    rgba(255, 255, 255, 0) 50%,
    rgba(0, 0, 0, 0.3) 50%
  );
  background-size: 100% 4px;
  z-index: 10;
  pointer-events: none;
  opacity: 0.6;
}

.terminal-container {
  position: relative;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: center;
}

/* 赛博渐变文字 */
.ascii-art {
  font-family: "Fira Code", "Consolas", monospace;
  font-size: 14px;
  line-height: 1.2;
  white-space: pre;
  margin: 0 0 20px 0;

  /* 霓虹渐变色 */
  background: linear-gradient(135deg, #00f3ff, #ff00ff, #00f3ff);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;

  /* 文字发光阴影 */
  filter: drop-shadow(0 0 8px rgba(0, 243, 255, 0.8))
    drop-shadow(0 0 20px rgba(255, 0, 255, 0.5));
  animation: shine 3s linear infinite;
}

/* 故障抖动效果 */
.glitch-active {
  transform: skewX(2deg) translateX(2px);
  filter: drop-shadow(2px 0 0 rgba(255, 0, 0, 0.8))
    drop-shadow(-2px 0 0 rgba(0, 255, 255, 0.8));
}

/* 光标 */
.cursor {
  animation: blink 1s step-end infinite;
  -webkit-text-fill-color: #00f3ff;
  color: #00f3ff;
}

/* 终端日志打字效果 */
.boot-log {
  font-family: "Consolas", monospace;
  color: #888;
  font-size: 12px;
  width: 100%;
  max-width: 400px;
  text-align: left;
  margin-top: 20px;
}

.log-line {
  margin-bottom: 4px;
  animation: fadeIn 0.3s ease-out;
}

.log-time {
  color: #00f3ff;
  margin-right: 8px;
}

.skip-hint {
  position: absolute;
  bottom: 30px;
  color: #555;
  font-family: "Consolas", monospace;
  font-size: 12px;
  z-index: 20;
  letter-spacing: 2px;
}

/* 动画定义 */
@keyframes pulse {
  0% {
    transform: scale(1);
    opacity: 0.6;
  }
  100% {
    transform: scale(1.5);
    opacity: 1;
  }
}

@keyframes shine {
  to {
    background-position: 200% center;
  }
}

@keyframes blink {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0;
  }
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(5px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* 整体淡出 */
.fade-leave-active {
  transition: opacity 0.8s ease;
}
.fade-leave-to {
  opacity: 0;
}
</style>
