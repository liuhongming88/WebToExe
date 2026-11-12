<template>
  <transition name="fade-slow">
    <div v-if="visible" class="splash-screen" @click="finishSplash">
      <!-- 背景极光 -->
      <div class="aurora-bg"></div>
      <!-- CRT 扫描线 -->
      <div class="scanlines"></div>

      <div class="terminal-container">
        <!-- 核心文字容器，带有 clip-path 扫描动画 -->
        <div class="text-wrapper" :class="{ 'scan-done': isScanDone }">
          <!-- 动态扫描激光束 -->
          <div class="laser-beam"></div>

          <pre class="ascii-art">{{ fullText }}</pre>
        </div>
      </div>

      <div class="skip-hint" :class="{ 'show-hint': isScanDone }">Click anywhere to skip_</div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";

const emit = defineEmits<{ (e: "finished"): void }>();
const visible = ref(true);
const isScanDone = ref(false);

const artLines = [
  " _       __     __  ______      __  __          ",
  "| |     / /__  / /_/_  __/___  / / / /____  _  __",
  "| | /| / / _ \\/ __ \\/ / / __ \\/ /_/ / __ \\| |/_/",
  "| |/ |/ /  __/ /_/ / / / /_/ / __  / /_/ />  <  ",
  "|__/|__/\\___/_.___/_/  \\____/_/ /_/\\____/_/|_|  ",
  "      由 liuhongming88 独立开发",
];
const fullText = artLines.join("\n");

// 纯 CSS 动画（clip-path 扫描 + 激光束），JS 只管时序，零逐帧渲染开销
let timeoutDone: ReturnType<typeof setTimeout> | null = null;
let timeoutFinish: ReturnType<typeof setTimeout> | null = null;

onMounted(() => {
  // 3 秒后扫描完成
  timeoutDone = setTimeout(() => {
    isScanDone.value = true;
  }, 3000);

  // 再停留 2 秒（总计 5 秒）后自动结束
  timeoutFinish = setTimeout(() => {
    finishSplash();
  }, 5000);
});

const finishSplash = () => {
  if (!visible.value) return;
  if (timeoutDone) {
    clearTimeout(timeoutDone);
    timeoutDone = null;
  }
  if (timeoutFinish) {
    clearTimeout(timeoutFinish);
    timeoutFinish = null;
  }
  visible.value = false;
  emit("finished");
};

onUnmounted(() => {
  if (timeoutDone) clearTimeout(timeoutDone);
  if (timeoutFinish) clearTimeout(timeoutFinish);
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
  will-change: opacity;
}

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
}

/* 文字包裹层：clip-path 从左往右扫描显现 */
.text-wrapper {
  position: relative;
  clip-path: inset(0 100% 0 0);
  animation: scan-reveal 3s cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
}

/* 扫描完成后的霓虹呼吸 */
.scan-done .ascii-art {
  animation: glow-pulse 2s ease-in-out infinite alternate;
}

.ascii-art {
  font-family: "Fira Code", "Consolas", monospace;
  font-size: 16px;
  line-height: 1.2;
  white-space: pre;
  margin: 0;

  /* 赛博渐变流光 */
  background: linear-gradient(135deg, #00f3ff, #ff00ff, #00f3ff);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;

  /* 霓虹发光：text-shadow 代替 filter，渲染更快 */
  text-shadow: 0 0 10px rgba(0, 243, 255, 0.5), 0 0 20px rgba(255, 0, 255, 0.3);
  animation: shine 3s linear infinite;
}

/* 激光束：跟着 clip-path 边缘移动 */
.laser-beam {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 4px;
  background: #fff;
  box-shadow: 0 0 15px 5px #00f3ff, 0 0 30px 10px #ff00ff;
  opacity: 0;
  animation: laser-move 3s cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
}

.skip-hint {
  position: absolute;
  bottom: 30px;
  color: #555;
  font-family: "Consolas", monospace;
  font-size: 12px;
  z-index: 20;
  opacity: 0;
  transition: opacity 0.5s;
}

.show-hint {
  opacity: 1;
}

/* ===== 核心动画定义 ===== */

/* 1. 扫描显现（左至右揭开） */
@keyframes scan-reveal {
  0% {
    clip-path: inset(0 100% 0 0);
  }
  100% {
    clip-path: inset(0 0 0 0);
  }
}

/* 2. 激光束跟随移动，最后消失 */
@keyframes laser-move {
  0% {
    left: 0;
    opacity: 1;
  }
  95% {
    left: 100%;
    opacity: 1;
  }
  100% {
    left: 100%;
    opacity: 0;
  }
}

/* 3. 扫描完的呼吸灯（只闪光影，不改透明度） */
@keyframes glow-pulse {
  0% {
    text-shadow: 0 0 10px rgba(0, 243, 255, 0.5), 0 0 20px rgba(255, 0, 255, 0.3);
  }
  100% {
    text-shadow: 0 0 20px rgba(0, 243, 255, 0.8), 0 0 40px rgba(255, 0, 255, 0.6);
  }
}

/* 背景极光 */
@keyframes pulse {
  0% {
    transform: scale(1) translateZ(0);
    opacity: 0.5;
  }
  100% {
    transform: scale(1.3) translateZ(0);
    opacity: 0.8;
  }
}

/* 渐变流光 */
@keyframes shine {
  to {
    background-position: 200% center;
  }
}

/* 整体淡出 */
.fade-slow-leave-active {
  transition: opacity 0.6s ease-in;
}
.fade-slow-leave-to {
  opacity: 0;
}
</style>
