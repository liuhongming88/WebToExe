<template>
  <transition name="fade-slow">
    <div
      v-if="visible"
      class="splash-screen"
      :style="{ '--splash-dialog-h': `${Math.max(0, bottomInset)}px` }"
      @click="emitFinished"
    >
      <!-- 启动动画 = 中栏「网页窗口」的内容：主界面其余部分照常显示、照常可交互。
           视频铺满中栏窗口区域（等比裁切填充，不留上下黑边），顶栏只是窗口边框，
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
import { ref, onMounted, onUnmounted } from "vue";

const emit = defineEmits<{ (e: "ready"): void; (e: "finished"): void }>();

/** 底部要留出来的高度（px）：中栏下方的工具条（输入框 + 悬浮坞）不能被视频压住。
 *  由 MainLayout 实测「中栏底边 → 输入框顶边」的距离传进来；0 = 铺满（聊天/儿童模式无工具条）。 */
const props = withDefaults(defineProps<{ bottomInset?: number }>(), { bottomInset: 0 });

/** 本次进程是否已播过开机动画：模块级变量，路由切换（如全局设置→返回工作台）
 *  重建组件实例时仍然保留 → 只有软件启动那一次播放，返回工作台不再重播。
 *  V9.2 起默认取消开机视频：初值直接为 true，打开软件不再播放；
 *  如需恢复，把这里改回 false 即可。 */
let playedThisLaunch = true;

const visible = ref(!playedThisLaunch);
const videoRef = ref<HTMLVideoElement | null>(null);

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
let pastHold = false; // 已过定格窗口（视频结束后 2s）
let finished = false;

// emitFinished 幂等：@ended→ready→reveal / @error / 点击 / 兜底四路汇合，谁先到都只执行一次。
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

/** 展开网页：已过定格窗口即收尾（不再依赖网页子窗口是否挂载）。
 *  V8.4.44 起开机固定落开发者终端，纯 API 终端根本不创建原生 Webview，
 *  旧条件（!webchat.mounted）会让动画永远等不到 reveal，只能靠 9s 兜底。 */
const reveal = () => {
  if (finished || !pastHold) return;
  revealTimer = setTimeout(emitFinished, RENDER_MS);
};

/** 视频播完：立刻放行网页闸门（专业/聊天模式才有网页），定格 2s 后淡出 */
const onVideoEnded = () => {
  if (finished || readySent) return;
  readySent = true;
  emit("ready"); // → 闸门放行（有线网页时立刻挂载；终端模式无网页，纯放行）
  holdTimer = setTimeout(() => {
    pastHold = true;
    reveal();
  }, HOLD_MS);
};

onMounted(() => {
  playedThisLaunch = true;
  // 本次进程已经播过（如从全局设置返回主界面）：不再播放，立即通知外层收尾，
  // 否则外层会一直等 @finished，导致首启功能引导被无限期推迟。
  if (!visible.value) {
    emit("finished");
    return;
  }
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
        // 仍失败：交给 FALLBACK_MS 绝对兜底放行
      }
    });
  }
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
/* 启动层只盖「中栏」：绝对定位铺满 .center（中栏 position:relative），
   左右两栏照常显示、照常可点，不再是满屏盖住整个软件窗口。 */
.splash-screen {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  /* 底部留出中栏工具条（主脑控制台 / 对话框）的高度，不被黑底盖住：
     --splash-dialog-h 由 MainLayout 实测「中栏底边 → 工具条顶边」传入；
     黑底到此为止，工具条从缺口自然露出、保持可交互。0 = 铺满（儿童模式无工具条）。
     视频画面同步不再上移补偿（见 .window-video），100% 即正确的可视区。 */
  bottom: var(--splash-dialog-h, 0px);
  z-index: 3000;
  background: #000;
  display: flex;
  cursor: pointer;
  overflow: hidden;
  will-change: opacity;
  /* 注意：这里【不能】羽化本层。本层的黑底职责是遮住下层界面（含「网页正在加载…」
     占位提示）——一旦边缘变半透明，ready 之后占位符就会从四边/四角漏出来。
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
  font-size: var(--fs-12);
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

/* 画面区吃掉顶栏以外的全部空间；视频铺满整块（等比裁切填充），底边直抵输入框上沿不留黑边 */
.video-body {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  background: #000;
  overflow: hidden;
}
.window-video {
  display: block;
  width: 100%;
  /* 黑底已留出底部工具条（splash-screen bottom: dialog-h），本层 100% 即正确可视区
     （中栏顶 → 工具条顶）。视频铺满该可视区，等比裁切填充不留黑边。
     旧实现「+dialog-h 再上移 dialog-h」是为黑底铺满时把画面中心挪到对话框以上；
     现在黑底本身不含工具条，100% 即可，不再需要补偿上移。 */
  height: 100%;
  object-fit: cover;
  background: #000;
  pointer-events: none; /* 点击穿透到父层，统一由 splash-screen 处理跳过 */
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
