<script setup lang="ts">
/**
 * 窗口标题栏（V8.0 · 全窗口唯一一条顶栏）
 *
 * ## 为什么改成自绘
 * `titleBarStyle: "Overlay"` 在 tauri 里是 **macOS 专属**（tauri-runtime-wry 的
 * `title_bar_style` 实现整体包在 `#[cfg(target_os = "macos")]` 里），Windows 上是空操作：
 * 原生标题栏照旧存在。于是「原生标题栏」+「本组件那条透明带」+「TabBar」三层堆叠，
 * 用户看到的就是顶部两行都在放手机按钮。
 *
 * 现在 tauri.conf.json 用 `decorations: false` 彻底关掉原生装饰，本组件成为唯一一条
 * 标题栏（36px）：左侧品牌 + 中间拖拽区，右端依次是
 *   📱 手机直连 → 分隔线 → 最小化 → 最大化/还原 → 关闭
 * 即用户要求的「手机图标在最小化按钮左边」。
 *
 * ## 无边框窗口的系统行为（tao 0.37 已内建，不用自己造）
 * - 客户区铺满整窗：`WM_NCCALCSIZE` 返回 0；
 * - 四边/四角拖拽缩放：`WM_NCHITTEST` 走内建 hit_test（要求 resizable=true）；
 * - 最大化自动避让任务栏（含自动隐藏任务栏留 1px）：`WM_NCCALCSIZE` 里按 rcWork 收敛；
 * - 拖拽/双击最大化：`data-tauri-drag-region` + 本组件的 dblclick。
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { api } from "../../api/invoke";
import { useKidmodeStore } from "../../stores/kidmode";
import ModeSwitch from "../common/ModeSwitch.vue";
import { useDevmodeStore } from "../../stores/devmode";
import { shouldNotifyDone, useTrayQueueStore } from "../../stores/trayQueue";
import proLogo from "../../assets/brand/professional.png";
import devLogo from "../../assets/brand/developer.png";
import kidLogo from "../../assets/brand/children.png";

const emit = defineEmits<{ "open-mobile": []; "open-guide": [] }>();
const kid = useKidmodeStore();
const dev = useDevmodeStore();
const tray = useTrayQueueStore();
/** 三模式共用同一品牌轮廓，以用户确认的三款 Logo 区分当前模式。 */
const modeLogo = computed(() => (kid.enabled ? kidLogo : dev.enabled ? devLogo : proLogo));

/** 浏览器预览（没有 Tauri 注入）时不触碰窗口 API，否则 setup 抛错会导致整页白屏 */
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const win = DESKTOP ? getCurrentWindow() : null;
/** 最大化态：用于切换「最大化 □ / 还原 ❐」图标 */
const maximized = ref(false);
/** 运行时版本号：让用户一眼区分“跑的是不是最新包”，避免旧 exe 背锅。 */
const version = ref("");
let unlisten: (() => void) | null = null;

/** 当前长任务的摘要：取终端里第一条 `req` 行（用户需求），用于托盘 tooltip。 */
const currentTask = computed(() => {
  const req = dev.lines.find((l) => l.kind === "req");
  return (req?.text || "").replace(/^>\s*/, "").trim();
});

// 主脑写码 / 纯对话 / 桌面操作等长任务没有走挂机队列，但窗口关到托盘后
// 用户仍需要从 tooltip 看到“现在在干什么”。busy 翻转或需求文案到达时同步。
watch(
  [() => dev.busy, currentTask],
  ([busy, task]) => {
    void api.traySetTask(busy ? task || "任务执行中" : null).catch(() => {
      /* 托盘不可用时静默：tooltip 是增强体验，不影响主任务 */
    });
  },
  { immediate: true },
);

/** 最后一条「已定论」日志：用来判断这轮任务算成功还是失败（stream 行是过程，跳过）。 */
function lastSettledKind(): "ok" | "warn" | "err" | null {
  for (let i = dev.lines.length - 1; i >= 0; i--) {
    const k = dev.lines[i].kind;
    if (k === "ok" || k === "warn" || k === "err") return k;
  }
  return null;
}

// V9.0：写码 / 分析 / 对话 / 桌面操作等**所有**长任务都进托盘队列（不再只覆盖编译打包）。
// 这些任务由用户在前台发起，不属于 L7「自主挂机」，因此 push 用 force 记账
// （不产生任何自主执行，只让设置页队列面板看到真实在跑的任务）。
// 完成通知仍走下方 notifyDone；编译打包在 runTrackedBuild 里已由托盘队列弹过通知，
// 用 lastTrayNotifyAt 去重，这里出队时传 notify=false，避免重复弹。
let busySince = 0;
/** 本轮 busy 的托盘队列配对：resolve 时 begin 已完成，保证 finish 顺序正确。 */
let busyTray: Promise<string> | null = null;
watch(
  () => dev.busy,
  (busy) => {
    if (busy) {
      busySince = Date.now();
      const label = `主脑任务：${currentTask.value || "执行中"}`.slice(0, 40);
      busyTray = tray.push(label, true).then(async (id) => {
        if (id) await tray.begin(id, label);
        return id;
      });
      return;
    }
    const pendingTray = busyTray;
    busyTray = null;
    if (!busySince) return;
    const since = busySince;
    busySince = 0;
    const task = currentTask.value;
    const failed = lastSettledKind() === "err";
    // 出队（先于通知去重，避免「编译已通知」分支把队列条目留在 running）
    if (pendingTray) {
      void pendingTray.then((id) => {
        if (id) void tray.finish(id, !failed, undefined, undefined, false);
      });
    }
    if (dev.lastTrayNotifyAt >= since) return;
    // V9.0 通知策略：成功任务在「仅失败通知」下不打扰，失败始终通知。
    if (!shouldNotifyDone(!failed)) return;
    const title = failed ? "❌ 任务失败" : "🎉 任务完成";
    const body = task
      ? `${failed ? "未完成" : "已完成"}：${task.slice(0, 80)}`
      : "后台任务已结束";
    void api.notifyDone(title, body).catch(() => {
      /* 通知不可用（权限/非 Tauri 预览）时静默，不影响任务 */
    });
  },
  // sync：drainQueue 可能在 busy=false 的同一 tick 立刻把 busy 设回 true，
  // 批处理会吞掉这次「完成」瞬时状态。
  { flush: "sync" },
);

async function syncMaximized() {
  if (!win) return;
  try {
    maximized.value = await win.isMaximized();
  } catch {
    /* 权限缺失/平台不支持时保持默认 */
  }
}

onMounted(async () => {
  if (!win) return;
  await syncMaximized();
  tray.startPolling();
  try {
    version.value = await getVersion();
  } catch {
    /* 浏览器预览/权限缺失时不显示版本，不影响标题栏 */
  }
  try {
    unlisten = await win.onResized(() => void syncMaximized());
  } catch {
    /* 监听失败不影响按钮本身 */
  }
});

onUnmounted(() => {
  tray.stopPolling();
  unlisten?.();
  unlisten = null;
});

function openMobile() {
  emit("open-mobile");
}

/** 🎓 新手引导：交给宿主（MainLayout）弹 FeatureGuide——引导弹窗全局唯一实例在那里 */
function openGuide() {
  emit("open-guide");
}

async function minimize() {
  if (!win) return;
  try {
    await win.minimize();
  } catch {
    /* 忽略 */
  }
}

async function toggleMax() {
  if (!win) return;
  try {
    await win.toggleMaximize();
  } catch {
    /* 忽略 */
  }
}

async function closeWin() {
  if (!win) return;
  try {
    await win.close();
  } catch {
    /* 忽略 */
  }
}

// 儿童模式退出不再单独放 🚀：标题栏常驻三档 ModeSwitch（👦/🛠/🚀），
// 家长点 🛠 回专业工作台、点 🚀 回开发者终端，专业模式入口由此恢复。
</script>

<template>
  <!-- 整条可拖拽：用 "deep" 让子树任意位置都能拖（按钮是 clickable 元素，Tauri 会
       自动排除、保持可点击）；双击最大化由 Tauri 内建脚本处理，不要再挂 @dblclick
       （脚本已 invoke internal_toggle_maximize，再挂一次会连切两下变成无反应）。 -->
  <div class="tb" data-tauri-drag-region="deep">
    <!-- 左：品牌（只保留 logo + 名称，刘总要求去掉后面的「AI 软件工厂」副标） -->
    <div class="tb-brand">
      <img class="tb-logo" :src="modeLogo" alt="" aria-hidden="true" />
      <span class="tb-name">WebToExeLhm</span>
      <span v-if="kid.enabled" class="tb-mode-badge">儿童模式</span>
      <span v-if="version && !kid.enabled" class="tb-ver">V{{ version.replace(/\.0$/, "") }}</span>
      <!-- 构建标识：蓝图编译器的识别元素，灯色跟随挂机队列实时状态 -->
      <span
        v-if="!kid.enabled"
        class="tb-build"
        :class="{ run: tray.snapshot.running > 0 }"
        :title="tray.snapshot.running > 0 ? '构建引擎：运行中' : '构建引擎：空闲'"
      >
        <i class="tb-build-sq"></i>BUILD
      </span>
      <!-- 托盘挂机队列：后端状态机实时快照（运行中优先显示任务标签） -->
      <span
        v-if="!kid.enabled && tray.busy"
        class="tb-tray"
        :title="tray.snapshot.running > 0 ? `正在挂机：${tray.snapshot.label || '任务'}（排队 ${tray.snapshot.queued}）` : `挂机队列：${tray.snapshot.queued} 个任务排队`"
      >
        <span class="tb-tray-dot" :class="{ run: tray.snapshot.running > 0 }"></span>
        {{
          tray.snapshot.running > 0
            ? (tray.snapshot.label || "挂机中")
            : `排队 ${tray.snapshot.queued}`
        }}
      </span>
    </div>

    <div class="tb-spacer"></div>

    <!-- 三档模式切换（👦 儿童 / 🛠 专业 / 🚀 开发者）：常驻标题栏、手机图标左边。
         儿童模式下同样可见——家长由此退出儿童进入专业 / 开发者，不再只有「强制回终端」一条路 -->
    <ModeSwitch class="tb-kid" variant="single" @mousedown.stop />

    <!-- 🎓 新手引导：右上角、📱 手机图标左边（原在控制坞，折叠成 2 行会错位，上移标题栏） -->
    <button
      class="tb-guide"
      type="button"
      title="新手引导：5 分钟上手全流程"
      aria-label="新手引导"
      @click.stop="openGuide"
      @mousedown.stop
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M22 10 12 5 2 10l10 5 10-5z" />
        <path d="M6 12v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5" />
      </svg>
    </button>
    <!-- 右：📱 手机直连（紧贴最小化按钮左侧）→ 扩展中心【手机遥控】Tab -->
    <button
      class="tb-phone"
      type="button"
      title="手机直连 · 扫码远程指挥电脑"
      aria-label="手机直连"
      @click.stop="openMobile"
      @mousedown.stop
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="7" y="3" width="10" height="18" rx="2.5" />
        <path d="M11 17.5h2" />
      </svg>
    </button>
    <span class="tb-sep" aria-hidden="true"></span>

    <!-- 系统窗口控制按钮（自绘，位置与原生一致：右端三个 44×36） -->
    <button class="tb-ctl" type="button" title="最小化" aria-label="最小化" @click.stop="minimize" @mousedown.stop>
      <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">
        <path d="M0 5.5h10" />
      </svg>
    </button>
    <button class="tb-ctl" type="button" :title="maximized ? '向下还原' : '最大化'" :aria-label="maximized ? '向下还原' : '最大化'" @click.stop="toggleMax" @mousedown.stop>
      <svg v-if="!maximized" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">
        <rect x="0.5" y="0.5" width="9" height="9" />
      </svg>
      <svg v-else viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">
        <rect x="0.5" y="2.5" width="7" height="7" />
        <path d="M2.5 2.5V0.5h7v7h-2" />
      </svg>
    </button>
    <!-- 关闭按钮：常驻右端，带独立描边和悬停红底，避免“找不到关闭按钮” -->
    <button class="tb-ctl close" type="button" title="关闭窗口" aria-label="关闭窗口" @click.stop="closeWin" @mousedown.stop>
      <svg viewBox="0 0 10 10" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.35">
        <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
/* 唯一一条标题栏：34px，纯色底 + 1px 硬描边（无边框窗口没有原生描边，靠它收边）。 */
.tb {
  display: flex;
  align-items: center;
  height: 34px;
  flex-shrink: 0;
  /* Compiler Shell：纯色近黑底 + 1px 硬线，不用渐变、不用主题色顶边 */
  background: var(--surface-0);
  border-top: none;
  border-bottom: 1px solid var(--line);
  box-sizing: border-box;
  color: var(--t1);
  font-family: var(--font-mono);
  user-select: none;
  -webkit-user-select: none;
  position: relative;
  z-index: 10000;
}

/* 构建标识：方块状态灯 + BUILD 字样，空闲灰、运行中青绿 */
.tb-build {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--line);
  border-radius: 2px;
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.06em;
  line-height: 15px;
  color: var(--t3);
  user-select: none;
}
.tb-build-sq {
  width: 5px;
  height: 5px;
  background: var(--t3);
  flex: 0 0 auto;
}
.tb-build.run {
  color: var(--c-ok);
  border-color: color-mix(in srgb, var(--c-ok) 55%, transparent);
}
.tb-build.run .tb-build-sq { background: var(--c-ok); }

/* ---- 左：品牌 ---- */
.tb-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-left: 12px;
  flex-shrink: 0;
}
.tb-logo {
  width: 20px;
  height: 20px;
  border-radius: 2px;
  display: block;
  object-fit: cover;
  box-shadow: none;
}
.tb-mode-badge {
  margin-left: 3px;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--kid-primary-bg, #ffeff5);
  color: var(--kid-primary-deep, #a6767d);
  font-family: var(--font-sans);
  font-size: 11px;
  font-weight: 700;
}
.tb-name {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--t1);
}
.tb-ver {
  margin-left: 6px;
  padding: 0 4px;
  border-radius: 2px;
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.02em;
  line-height: 15px;
  color: var(--t3);
  background: transparent;
  border: 1px solid var(--line);
}
.tb-tray {
  margin-left: 8px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 190px;
  padding: 0 6px;
  border-radius: 2px;
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  color: var(--t2);
  background: transparent;
  border: 1px solid var(--line);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tb-tray-dot {
  width: 5px;
  height: 5px;
  flex: 0 0 auto;
  border-radius: 1px;
  background: var(--c-gold);
}
.tb-tray-dot.run {
  background: var(--c-ok);
  animation: tb-pulse 1.4s ease-in-out infinite;
}
@keyframes tb-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
/* ---- 三档模式切换（👦/🛠/🚀）：根是三颗图标的并排组，尺寸交给 ModeSwitch 自身，
       这里只留间距与标题栏内的悬停观感（覆盖到组内每颗 .one） ---- */
.tb .tb-kid {
  margin-right: 2px;
  color: var(--t3);
}
.tb .tb-kid :deep(.one) {
  width: 28px;
  height: 24px;
  border-radius: 2px;
  background: transparent;
}
.tb .tb-kid :deep(.one:hover) {
  transform: none;
  color: var(--t1);
  background: var(--ink-1);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}
.tb .tb-kid :deep(.one:active) { transform: none; }
.tb .tb-kid :deep(.one.on) {
  color: var(--accent);
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--accent);
}
:global(:root[data-theme="light"] .tb .tb-kid) {
  color: #5b6472;
}
:global(:root[data-theme="light"] .tb .tb-kid .one) {
  background: transparent;
  box-shadow: none;
}
:global(:root[data-theme="light"] .tb .tb-kid .one:hover) {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent) inset;
}
:global(:root[data-theme="light"] .tb .tb-kid .one.on) {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent) inset;
}

/* 中间可拖拽空白 */
.tb-spacer {
  flex: 1;
  min-width: 24px;
  height: 100%;
}

/* ---- 右：📱 手机直连（最小化按钮左边） ---- */
.tb-phone {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 24px;
  margin-right: 2px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--t3);
  cursor: pointer;
  transition: color 0.12s, background 0.12s, box-shadow 0.12s;
}
.tb-phone:hover {
  color: var(--accent);
  background: var(--ink-1);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}
.tb-phone:active {
  background: var(--ink-2);
}

/* ---- 🎓 新手引导（📱 手机图标左边，与手机按钮同尺寸同观感） ---- */
.tb-guide {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 24px;
  margin-right: 2px;
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--t3);
  cursor: pointer;
  transition: color 0.12s, background 0.12s, box-shadow 0.12s;
}
.tb-guide:hover {
  color: var(--accent);
  background: var(--ink-1);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}
.tb-guide:active {
  background: var(--ink-2);
}

/* 分割线：区分业务入口与系统按钮 */
.tb-sep {
  width: 1px;
  height: 14px;
  margin-right: 4px;
  background: var(--line);
  flex-shrink: 0;
}

/* ---- 系统窗口控制按钮：44×34，悬停中性灰（关闭按钮同样不做红色） ---- */
.tb-ctl {
  width: 44px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--t2);
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}
.tb-ctl:hover {
  background: var(--ink-2);
  color: var(--t1);
}
.tb-ctl:active {
  background: var(--ink-1);
}
.tb-ctl.close {
  margin-left: 2px;
  border-left: 1px solid var(--line);
  /* X 用常规文字色，不再用红色 */
  color: var(--text-main);
}
.tb-ctl.close:hover {
  background: var(--ink-2);
  color: var(--t1);
}
.tb-ctl.close:active {
  background: var(--ink-1);
}

/* ---- 浅色主题（儿童模式 / 手动切换）：标题栏跟着变白，文字转深 ---- */
:global(:root[data-theme="light"] .tb) {
  background: #fbfbfa;
  border-bottom-color: var(--line);
}
:global(:root[data-theme="light"] .tb-name) {
  color: #1b1b19;
}
:global(:root[data-theme="light"] .tb-phone) {
  color: #5c5c58;
}
:global(:root[data-theme="light"] .tb-phone:hover) {
  color: var(--accent);
  background: var(--ink-1);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}
:global(:root[data-theme="light"] .tb-guide) {
  color: #5c5c58;
}
:global(:root[data-theme="light"] .tb-guide:hover) {
  color: var(--accent);
  background: var(--ink-1);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}
:global(:root[data-theme="light"] .tb-sep) {
  background: var(--line);
}
:global(:root[data-theme="light"] .tb-ctl) {
  color: #3c3c38;
}
:global(:root[data-theme="light"] .tb-ctl:hover) {
  background: rgba(0, 0, 0, 0.07);
  color: #111;
}
:global(:root[data-theme="light"] .tb-ctl:active) {
  background: rgba(0, 0, 0, 0.04);
}
:global(:root[data-theme="light"] .tb-ctl.close) {
  color: #3c3c38;
}

/* ---- 儿童模式专属：白底 + 魔法主题色描边（换色即时生效） ----
   整条选择器放进 :global，避免编译成只匹配 html 的规则，把控件尺寸误套到根节点。 */
:global(html[data-mode="kid"] .tb) {
  height: 48px;
  background: #ffffff;
  border-bottom: 1px solid var(--kid-primary-light, #ffd7e7);
  box-shadow: none;
  font-family: var(--font-sans);
}
:global(html[data-mode="kid"] .tb-brand) { padding-left: 16px; gap: 10px; }
:global(html[data-mode="kid"] .tb-logo) {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  box-shadow: 0 3px 10px var(--kid-primary-light, #ffd7e7);
}
:global(html[data-mode="kid"] .tb-name) {
  color: #44364d;
  font-size: 16px;
  font-weight: 700;
}
:global(html[data-mode="kid"] .tb .tb-kid) {
  gap: 5px;
  padding: 4px;
  border-radius: 999px;
  background: #f8f3f7;
}
:global(html[data-mode="kid"] .tb .tb-kid .one) {
  width: 32px;
  height: 30px;
  border-radius: 999px;
  color: #968697;
}
:global(html[data-mode="kid"] .tb .tb-kid .one.on) {
  color: #fff;
  background: var(--kid-primary, #ffb6c1);
  box-shadow: 0 2px 7px var(--kid-primary-light, #ffd7e7);
}
:global(html[data-mode="kid"] .tb-phone) {
  width: 34px;
  height: 32px;
  border-radius: 999px;
  color: #8b7f93;
}
:global(html[data-mode="kid"] .tb-guide) {
  width: 34px;
  height: 32px;
  border-radius: 999px;
  color: #8b7f93;
}
:global(html[data-mode="kid"] .tb-guide:hover) {
  background: rgba(0, 0, 0, 0.06);
  color: #4a4050;
}
:global(html[data-mode="kid"] .tb-sep) { height: 18px; background: #f0e2eb; }
:global(html[data-mode="kid"] .tb-ctl) { height: 48px; color: #796c80; }
:global(html[data-mode="kid"] .tb-ctl) {
  color: #4a4050;
}
:global(html[data-mode="kid"] .tb-ctl:hover) {
  background: rgba(0, 0, 0, 0.06);
  color: #111;
}
</style>
