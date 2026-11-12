<template>
  <transition name="fade-slow">
    <div v-if="visible" ref="rootRef" class="splash-screen" @click="finishSplash">
      <!-- 启动动画 = 中栏「网页窗口」的内容：主界面其余部分照常显示、照常可交互。
           视频按 1280×720 原生尺寸为上限居中播放，绝不放大。顶栏只是窗口边框，
           不是旧动画叠层（极光 / CRT 扫描线 / ASCII 激光 / 品牌文字流光 / 跳过提示已全部清除）。 -->
      <div class="video-window">
        <div class="window-bar">
          <span class="w-dot close"></span>
          <span class="w-dot min"></span>
          <span class="w-dot max"></span>
          <span class="w-address"></span>
        </div>
        <div class="video-body">
          <video
            ref="videoRef"
            class="window-video"
            src="/splash-cyber.mp4"
            autoplay
            playsinline
            preload="auto"
            @ended="onVideoEnded"
            @error="finishSplash"
          ></video>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";

const emit = defineEmits<{ (e: "finished"): void }>();
const visible = ref(true);
const rootRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);

// 启动节奏：视频实测 3.000s（splash-cyber.mp4 mvhd 3000/1000），
// 播完定格最后一帧 2s → 共 5s 后放行网页。兜底 6s（比正常流程多 1s 容差），
// 只在加载异常 / ended 不触发时生效，不会在正常流程里抢跑。
const HOLD_MS = 2000;
const FALLBACK_MS = 6000;
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let timeoutFallback: ReturnType<typeof setTimeout> | null = null;

// finishSplash 幂等，@ended→定格 / @error / 点击 / 兜底四路汇合，谁先到都只执行一次。
const finishSplash = () => {
  if (!visible.value) return;
  if (holdTimer) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
  if (timeoutFallback) {
    clearTimeout(timeoutFallback);
    timeoutFallback = null;
  }
  visible.value = false;
  emit("finished"); // → RightPanel 调 webchat.markSplashReady()，网页就地出现
};

/** 视频播完：不立刻切，让最后一帧停留 2s，形成「3s 动画 + 2s 定格」的 5s 节奏 */
const onVideoEnded = () => {
  if (!visible.value || holdTimer) return;
  holdTimer = setTimeout(finishSplash, HOLD_MS);
};

onMounted(() => {
  // 网页窗口当前不可见（儿童 / 开发者模式、非工作台路由）：不放动画，立即放行网页子窗口，
  // 避免 splashReady 闸门卡死导致原生 WebView 永远不挂载。
  const root = rootRef.value;
  if (!root || root.getBoundingClientRect().width < 2) {
    finishSplash();
    return;
  }
  // 视频自带音轨（splash-cyber.mp4）：显式取消静音并拉满音量。
  const v = videoRef.value;
  if (v) {
    v.muted = false;
    v.volume = 1;
    v.play().catch(async () => {
      // 个别 WebView2 版本拦截「带声音自动播放」：降级静音，至少保证动画能放
      try {
        v.muted = true;
        await v.play();
      } catch {
        // 仍失败：交给 6s 绝对兜底放行
      }
    });
  }
  timeoutFallback = setTimeout(finishSplash, FALLBACK_MS);
});

onUnmounted(() => {
  if (holdTimer) clearTimeout(holdTimer);
  if (timeoutFallback) clearTimeout(timeoutFallback);
  // 停掉视频播放，避免离开后仍后台解码耗资源
  videoRef.value?.pause();
});
</script>

<style scoped>
/* 只覆盖「网页窗口」这一块（父级 .web-host 为 position:relative），
   主界面其余部分完全照常显示、照常可交互。不透明黑底遮住「网页正在加载…」占位提示。 */
.splash-screen {
  position: absolute;
  inset: 0;
  z-index: 10;
  background: #000;
  display: flex;
  cursor: pointer;
  overflow: hidden;
  will-change: opacity;
}

/* 视频窗口就是网页窗口：铺满该区域，不做浮窗、不加全屏幕布 */
.video-window {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  border-radius: 4px;
  overflow: hidden;
  background: #000;
  border: 1px solid rgba(140, 180, 255, 0.18);
}

/* 窗口顶栏：三点 + 地址条占位，纯窗口边框，不含任何文字/动画 */
.window-bar {
  flex: 0 0 28px;
  height: 28px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  background: #171b2b;
  border-bottom: 1px solid rgba(140, 180, 255, 0.12);
}
.w-dot { width: 8px; height: 8px; border-radius: 50%; opacity: 0.85; }
.w-dot.close { background: #ff605c; }
.w-dot.min { background: #ffbd44; }
.w-dot.max { background: #28c840; }
.w-address {
  flex: 1;
  height: 14px;
  margin-left: 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid rgba(255, 255, 255, 0.045);
}

/* 画面区吃掉顶栏以外的全部空间；视频居中、等比 contain，且不超过原生 1280×720 → 清晰 */
.video-body {
  flex: 1;
  min-height: 0;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #000;
}
.window-video {
  display: block;
  width: 100%;
  height: 100%;
  max-width: 1280px;
  max-height: 720px;
  object-fit: contain;
  background: #000;
  pointer-events: none; /* 点击穿透到父层，统一由 splash-screen 处理跳过 */
}

@media (max-width: 720px) {
  .window-bar { flex-basis: 22px; height: 22px; padding: 0 8px; }
}

/* 旧动画（极光 / 扫描线 / ASCII 激光 / 品牌文字流光 / 跳过提示）已全部移除，
   启动屏只剩窗口内的一层视频；fade-slow 仅为主界面进场过渡，不是旧动画。 */

/* 整体淡出 */
.fade-slow-leave-active {
  transition: opacity 0.6s ease-in;
}
.fade-slow-leave-to {
  opacity: 0;
}
</style>
