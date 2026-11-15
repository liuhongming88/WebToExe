<template>
  <transition name="fade-slow">
    <div v-if="visible" ref="rootRef" class="splash-screen" @click="emitFinished">
      <!-- 启动动画 = 中栏「网页窗口」的内容：主界面其余部分照常显示、照常可交互。
           视频按 1280×720 原生尺寸为上限居中播放，绝不放大。顶栏只是窗口边框，
           不是旧动画叠层（极光 / CRT 扫描线 / ASCII 激光 / 品牌文字流光 / 跳过提示已全部清除）。 -->
      <div class="video-window">
      <div class="window-bar">
        <!-- Windows 风格窗口栏（替代 Mac 红黄绿三圆点）：跳过按钮 + 地址条 + 静音，
             不模拟 Mac 窗口控件，避免 Windows 系统下违和；「跳过」是真实可用的入口 -->
        <button
          class="skip-btn"
          title="跳过启动动画，直接进入"
          aria-label="跳过启动动画"
          @click.stop="emitFinished"
        >
          ⏭ 跳过
        </button>
        <span class="w-address"></span>
          <!-- 关闭声音：用户不想要声音可点关，localStorage 记住，下次不再开声 -->
          <button
            class="mute-btn"
            :class="{ muted }"
            :title="muted ? '开启声音' : '关闭声音'"
            :aria-label="muted ? '开启声音' : '关闭声音'"
            @click.stop="toggleMute"
          >
            <svg v-if="!muted" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
            </svg>
            <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
              <line x1="23" y1="9" x2="17" y2="15"></line>
              <line x1="17" y1="9" x2="23" y2="15"></line>
            </svg>
          </button>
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
            @error="emitFinished"
          ></video>
        </div>
      </div>
    </div>
  </transition>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch } from "vue";
import { useWebchatStore } from "../stores/webchat";

const emit = defineEmits<{ (e: "ready"): void; (e: "finished"): void }>();

/** 本次进程是否已播过开机动画：模块级变量，路由切换（如全局设置→返回工作台）
 *  重建组件实例时仍然保留 → 只有软件启动那一次播放，返回工作台不再重播。 */
let playedThisLaunch = false;

const visible = ref(!playedThisLaunch);
const rootRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);
const webchat = useWebchatStore();

// 声音偏好：用户点「关闭声音」后持久化，下次启动默认不开声。
// 仅记录用户显式选择；WebView2 自动播放拦截触发的强制静音不写盘（属技术降级，非用户意愿）。
const MUTE_KEY = "wte_splash_muted";
const muted = ref(localStorage.getItem(MUTE_KEY) === "1");

/** 点图标切换静音：立即生效并记住，下次启动沿用 */
function toggleMute() {
  muted.value = !muted.value;
  localStorage.setItem(MUTE_KEY, muted.value ? "1" : "0");
  const v = videoRef.value;
  if (v) {
    v.muted = muted.value;
    v.volume = 1;
  }
}

// 启动节奏：视频实测 3.000s（splash-cyber.mp4 mvhd 3000/1000）。
// 网页已在视频播放期间预热挂载（RightPanel onMounted 延迟 attach），视频播完只是「显示」已就绪的网页。
// ① 视频播完（3.0s）立即 markSplashReady → 显示 HWND（资源已就绪，仅需首帧合成）；
// ② 定格帧继续垫底 2.0s（总 5.0s）让首帧渲染稳定，再淡出 → 无缝露出网页，无白块。
const HOLD_MS = 2000; // 视频结束 → 展开：定格 2.0s，总 5.0s
const RENDER_MS = 200; // 网页刚就绪（不足此时长）再补的渲染缓冲
const FALLBACK_MS = 9000; // 整体兜底（只在加载异常 / ended 不触发时生效，不抢跑常规流程）
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let revealTimer: ReturnType<typeof setTimeout> | null = null;
let timeoutFallback: ReturnType<typeof setTimeout> | null = null;
let readySent = false;
let pastHold = false; // 已过 4.8s 展开窗口
let mountedAt = 0; // 网页挂载完成时刻
let finished = false;

// finishFinished 幂等：@ended→ready→mounted / @error / 点击 / 兜底四路汇合，谁先到都只执行一次。
const emitFinished = () => {
  if (finished || !visible.value) return;
  finished = true;
  if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
  if (timeoutFallback) { clearTimeout(timeoutFallback); timeoutFallback = null; }
  // 兜底 / 点击 / @error 提前收尾时，确保网页至少被触发一次挂载（ready 尚未发过才补发）
  if (!readySent) {
    readySent = true;
    emit("ready");
  }
  visible.value = false;
  emit("finished"); // → RightPanel 隐藏定格帧，露出已就绪的网页
};

/** 展开网页：须已过 4.8s 窗口且网页已挂载；刚挂载不足 200ms 的补渲染缓冲 */
const reveal = () => {
  if (finished || !readySent || !pastHold || !webchat.mounted || !mountedAt) return;
  const since = Date.now() - mountedAt;
  const buf = since < RENDER_MS ? RENDER_MS - since : 0;
  revealTimer = setTimeout(emitFinished, buf);
};

/** 视频播完：立刻挂载网页（定格帧垫底），定格 1.8s 到 4.8s 展开 */
const onVideoEnded = () => {
  if (finished || readySent) return;
  readySent = true;
  emit("ready"); // → RightPanel 调 webchat.markSplashReady()，网页立即挂载（定格帧垫底）
  holdTimer = setTimeout(() => {
    pastHold = true;
    reveal();
  }, HOLD_MS);
};

onMounted(() => {
  // 网页窗口当前不可见（儿童 / 开发者模式、非工作台路由）：不放动画，立即放行网页子窗口，
  // 避免 splashReady 闸门卡死导致原生 WebView 永远不挂载。
  const root = rootRef.value;
  if (!root || root.getBoundingClientRect().width < 2) {
    emitFinished();
    return;
  }
  playedThisLaunch = true;
  // 视频自带音轨（splash-cyber.mp4）：尊重持久化偏好（muted 则默认无声），否则取消静音并拉满音量。
  const v = videoRef.value;
  if (v) {
    v.muted = muted.value;
    v.volume = 1;
    v.play().catch(async () => {
      // 个别 WebView2 版本拦截「带声音自动播放」：降级静音，至少保证动画能放。
      // 图标同步为已静音（反映实际状态），但不写盘——这是技术降级，下次启动仍按用户偏好尝试。
      try {
        v.muted = true;
        muted.value = true;
        await v.play();
      } catch {
        // 仍失败：交给 6s 绝对兜底放行
      }
    });
  }
  // 网页挂载完成：记录就绪时刻；若已过 4.8s 展开窗口则立即展开。
  // 未过窗口则等 holdTimer（4.8s）触发 reveal()，那时网页早就绪，展开无空窗。
  // immediate：HMR 重载后网页可能早已挂载，需捕获既有状态，否则 mountedAt 不置位会卡到兜底。
  watch(
    () => webchat.mounted,
    (m) => {
      if (!m || finished) return;
      if (!mountedAt) mountedAt = Date.now();
      reveal();
    },
    { immediate: true },
  );
  timeoutFallback = setTimeout(emitFinished, FALLBACK_MS);
});

onUnmounted(() => {
  if (holdTimer) clearTimeout(holdTimer);
  if (revealTimer) clearTimeout(revealTimer);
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
  /* 注意：这里【不能】羽化本层。本层的黑底职责是遮住 .web-host 里那个
     「网页正在加载…」占位提示（见 RightPanel .tip）——一旦边缘变半透明，
     ready 之后占位符就会从启动屏四边/四角漏出来。
     羽化只加在 .window-video 上（视频画面 → 黑底），那里背后是纯黑，羽化不遮任何东西。 */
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

/* 窗口顶栏：跳过按钮 + 地址条占位，纯 Windows 风格窗口边框，不含任何文字/动画 */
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
/* 跳过启动动画：中性 Windows 风小按钮，真实可点（不模拟 Mac 窗口控件） */
.skip-btn {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 3px 10px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
  color: rgba(255, 255, 255, 0.75);
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s, color 0.2s, border-color 0.2s;
}
.skip-btn:hover {
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
  border-color: rgba(255, 255, 255, 0.35);
}
.w-address {
  flex: 1;
  height: 14px;
  margin-left: 12px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid rgba(255, 255, 255, 0.045);
}
/* 关闭声音按钮：顶栏右侧小图标，hover 提亮，静音态偏暖红 */
.mute-btn {
  margin-left: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: rgba(255, 255, 255, 0.55);
  cursor: pointer;
  transition: color 0.2s, background 0.2s;
}
.mute-btn:hover {
  color: rgba(255, 255, 255, 0.95);
  background: rgba(255, 255, 255, 0.08);
}
.mute-btn.muted {
  color: rgba(255, 170, 170, 0.85);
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
  /* 边缘羽化：四边向内 12% 线性渐隐，视频画面柔和融入黑底，去掉生硬直边 */
  -webkit-mask-image:
    linear-gradient(to right, transparent 0%, #000 12%, #000 88%, transparent 100%),
    linear-gradient(to bottom, transparent 0%, #000 12%, #000 88%, transparent 100%);
  -webkit-mask-composite: source-in;
  mask-image:
    linear-gradient(to right, transparent 0%, #000 12%, #000 88%, transparent 100%),
    linear-gradient(to bottom, transparent 0%, #000 12%, #000 88%, transparent 100%);
  mask-composite: intersect;
}

@media (max-width: 720px) {
  .window-bar { flex-basis: 22px; height: 22px; padding: 0 8px; }
}

/* 旧动画（极光 / 扫描线 / ASCII 激光 / 品牌文字流光 / 跳过提示）已全部移除，
   启动屏只剩窗口内的一层视频；fade-slow 仅为主界面进场过渡，不是旧动画。 */

/* 整体淡出：短促，尽量少露白 */
.fade-slow-leave-active {
  transition: opacity 0.35s ease-in;
}
.fade-slow-leave-to {
  opacity: 0;
}
</style>
