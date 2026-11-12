<template>
  <transition name="fade-slow">
    <div v-if="visible" class="splash-screen" @click="finishSplash">
      <!-- 背景极光，强制开启 GPU 加速 -->
      <div class="aurora-bg"></div>

      <!-- CRT 扫描线 -->
      <div class="scanlines"></div>

      <div class="terminal-container">
        <!-- 炫酷发光艺术字，加入硬件加速 -->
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
let reqId: number | null = null;

// requestAnimationFrame 打字机：速度与屏幕刷新率同步，不掉帧
let currentIndex = 0;
let lastTime = 0;
const charDelay = 12; // 每个字符间隔 12ms

const typeWriter = (timestamp: number) => {
  if (!lastTime) lastTime = timestamp;
  const deltaTime = timestamp - lastTime;

  // 达到时间间隔才输出字符
  if (deltaTime >= charDelay) {
    if (currentIndex < fullText.length) {
      displayText.value += fullText[currentIndex];
      currentIndex++;

      // 2% 概率触发故障闪烁
      if (Math.random() > 0.98) {
        isGlitching.value = true;
        setTimeout(() => (isGlitching.value = false), 50);
      }
      lastTime = timestamp;
    } else {
      // 打字结束：等日志放完再收场
      setTimeout(finishSplash, 2000);
      return;
    }
  }
  reqId = requestAnimationFrame(typeWriter);
};

// 终端日志行：push 时固定时间戳，避免 v-for 重渲染导致全部漂移为「当前时间」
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

let logTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  reqId = requestAnimationFrame(typeWriter);

  let logIndex = 0;
  logTimer = setInterval(() => {
    if (logIndex < bootSteps.length) {
      logs.value.push({ text: bootSteps[logIndex], time: getTime() });
      logIndex++;
    } else {
      if (logTimer) clearInterval(logTimer);
      logTimer = null;
    }
  }, 350);
});

const finishSplash = () => {
  if (!visible.value) return;
  if (reqId) {
    cancelAnimationFrame(reqId);
    reqId = null;
  }
  if (logTimer) {
    clearInterval(logTimer);
    logTimer = null;
  }
  visible.value = false;
  emit("finished");
};

onUnmounted(() => {
  if (reqId) cancelAnimationFrame(reqId);
  if (logTimer) clearInterval(logTimer);
});
</script>

<style scoped>
/* 核心：强制开启 GPU 硬件加速，避免画面闪烁和卡顿 */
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
  will-change: opacity;
}

/* 背景赛博极光：will-change 开启硬件加速 */
.aurora-bg {
  position: absolute;
  width: 800px;
  height: 800px;
  background: radial-gradient(
    circle,
    rgba(0, 243, 255, 0.15) 0%,
    rgba(255, 0, 255, 0.1) 40%,
    transparent 70%
  );
  filter: blur(80px);
  animation: pulse 4s ease-in-out infinite alternate;
  z-index: 1;
  will-change: transform, opacity;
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

/* 赛博渐变文字：text-shadow 代替 filter drop-shadow，渲染更快 */
.ascii-art {
  font-family: "Fira Code", "Consolas", monospace;
  font-size: 14px;
  line-height: 1.2;
  white-space: pre;
  margin: 0 0 20px 0;

  /* 霓虹渐变流光 */
  background: linear-gradient(135deg, #00f3ff, #ff00ff, #00f3ff);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;

  text-shadow: 0 0 10px rgba(0, 243, 255, 0.5), 0 0 20px rgba(255, 0, 255, 0.3);
  animation: shine 4s linear infinite;
  will-change: background-position;
}

/* 故障抖动效果：去掉 filter，改用 transform 实现 */
.glitch-active {
  transform: skewX(2deg) translateX(2px) scale(1.02);
  text-shadow: 2px 0 0 rgba(255, 0, 0, 0.8), -2px 0 0 rgba(0, 255, 255, 0.8);
}

/* 光标 */
.cursor {
  animation: blink 1s step-end infinite;
  -webkit-text-fill-color: #00f3ff;
  color: #00f3ff;
}

/* 终端日志：min-height 锁定容器高度，防止逐行冒出时上下跳动 */
.boot-log {
  font-family: "Consolas", monospace;
  color: #888;
  font-size: 12px;
  width: 100%;
  max-width: 400px;
  text-align: left;
  margin-top: 20px;
  min-height: 80px;
}

.log-line {
  margin-bottom: 4px;
  animation: slideIn 0.2s ease-out forwards;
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
    transform: scale(1) translateZ(0);
    opacity: 0.6;
  }
  100% {
    transform: scale(1.5) translateZ(0);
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

@keyframes slideIn {
  from {
    opacity: 0;
    transform: translateX(-10px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

/* 整体淡出：1s 贝塞尔曲线，电影片尾式优雅淡出 */
.fade-slow-leave-active {
  transition: opacity 1s cubic-bezier(0.4, 0, 0.2, 1);
}
.fade-slow-leave-to {
  opacity: 0;
}
</style>
