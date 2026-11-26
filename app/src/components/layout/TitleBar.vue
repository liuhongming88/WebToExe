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
import WebChatEntry from "../webchat/WebChatEntry.vue";
import { useDevmodeStore } from "../../stores/devmode";
import { shouldNotifyDone, useTrayQueueStore } from "../../stores/trayQueue";

const emit = defineEmits<{ "open-mobile": [] }>();
const kid = useKidmodeStore();
const dev = useDevmodeStore();
const tray = useTrayQueueStore();

const win = getCurrentWindow();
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
  try {
    maximized.value = await win.isMaximized();
  } catch {
    /* 权限缺失/平台不支持时保持默认 */
  }
}

onMounted(async () => {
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

async function minimize() {
  try {
    await win.minimize();
  } catch {
    /* 忽略 */
  }
}

async function toggleMax() {
  try {
    await win.toggleMaximize();
  } catch {
    /* 忽略 */
  }
}

async function closeWin() {
  try {
    await win.close();
  } catch {
    /* 忽略 */
  }
}

/** 儿童模式唯一退出入口（图标不写中文，避免标题栏出现文字堆叠）。 */
async function exitKid() {
  await kid.set(false);
  if (!dev.enabled) dev.setEnabled(true);
}
</script>

<template>
  <!-- 整条可拖拽：用 "deep" 让子树任意位置都能拖（按钮是 clickable 元素，Tauri 会
       自动排除、保持可点击）；双击最大化由 Tauri 内建脚本处理，不要再挂 @dblclick
       （脚本已 invoke internal_toggle_maximize，再挂一次会连切两下变成无反应）。 -->
  <div class="tb" data-tauri-drag-region="deep">
    <!-- 左：品牌（只保留 logo + 名称，刘总要求去掉后面的「AI 软件工厂」副标） -->
    <div class="tb-brand">
      <span class="tb-logo" aria-hidden="true">W</span>
      <span class="tb-name">WebToExeLhm</span>
      <span v-if="version && !kid.enabled" class="tb-ver">v{{ version }}</span>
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

    <!-- 儿童模式：唯一退出入口（🚀 回开发者终端），不再额外占一条 48px 顶栏 -->
    <button
      v-if="kid.enabled"
      class="tb-exit"
      type="button"
      title="回到开发者终端"
      aria-label="回到开发者终端"
      @click.stop="exitKid"
      @mousedown.stop
    >
      🚀
    </button>

    <!-- 💬 网页 AI：回网页对话 + 切换站点（豆包 / DeepSeek / 通义）+ 粘贴网址当插件插入。
         放在儿童模式入口左边、手机图标同排——开发者终端和聊天态下都常驻。 -->
    <WebChatEntry v-if="!kid.enabled" class="tb-chat" />

    <!-- 👦 儿童模式入口：从底部坞搬到标题栏，放在手机图标左边（坞里不再为它单占一条） -->
    <ModeSwitch v-if="!kid.enabled" class="tb-kid" variant="single" @mousedown.stop />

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
/* 唯一一条标题栏：36px，底色跟随主题变量（深色渐变 / 浅色白底），
   底部一条极细分割线（无边框窗口没有原生描边，靠它收边）。
   以前这里写死深色渐变，儿童模式（浅色）下标题栏仍是黑的——刘总实测问题之一。 */
.tb {
  display: flex;
  align-items: center;
  height: 36px;
  flex-shrink: 0;
  /* 不依赖 color-mix：老 WebView2 不支持时会让 background 整条失效，露出窗口黑底。
     深色模式用深蓝灰渐变 + 顶部主题色细线，浅色/儿童模式由下面规则覆盖成白底。 */
  background: linear-gradient(180deg, #252b38, var(--bg-header));
  border-top: 2px solid var(--accent);
  border-bottom: 1px solid var(--border-color);
  box-sizing: border-box;
  color: var(--text-main);
  user-select: none;
  -webkit-user-select: none;
  position: relative;
  z-index: 10000;
}

/* ---- 左：品牌 ---- */
.tb-brand {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-left: 12px;
  flex-shrink: 0;
}
.tb-logo {
  width: 17px;
  height: 17px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--fs-12);
  font-weight: 700;
  color: #0b0d12;
  background: linear-gradient(135deg, var(--accent, #23d5d5), #4f8ef7);
  box-shadow: 0 0 8px rgba(35, 213, 213, 0.35);
}
.tb-name {
  font-size: var(--fs-13);
  font-weight: 600;
  letter-spacing: 0.2px;
  color: var(--text-main);
}
.tb-ver {
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: var(--fs-12);
  font-weight: 500;
  letter-spacing: 0.2px;
  color: var(--text-muted);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.tb-tray {
  margin-left: 8px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 190px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: var(--fs-12);
  font-weight: 500;
  color: var(--text-main);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tb-tray-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: #f0a020;
  box-shadow: 0 0 0 2px rgba(240, 160, 32, 0.16);
}
.tb-tray-dot.run {
  background: #22c55e;
  box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.18);
  animation: tb-pulse 1.4s ease-in-out infinite;
}
@keyframes tb-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
/* 儿童模式退出入口：只放图标，标题栏不出现中文字符堆叠 */
.tb-exit {
  width: 30px;
  height: 26px;
  margin-right: 4px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: transparent;
  font-size: 13px;
  cursor: pointer;
  transition: all .15s ease;
}
.tb-exit:hover {
  border-color: var(--kid-primary, #FFB6C1);
  background: var(--kid-primary-light, rgba(255, 182, 193, 0.18));
  transform: translateY(-1px);
}

/* ---- 👦 儿童模式入口：与右侧手机图标同尺寸同悬停反馈（覆盖 ModeSwitch 自带的 .one） ---- */
.tb .tb-kid {
  width: 32px;
  height: 26px;
  margin-right: 2px;
  border-radius: var(--r-sm, 8px);
  background: transparent;
  font-size: 15px;
  color: var(--text-muted);
}
.tb .tb-kid:hover {
  transform: none;
  color: #23d5d5;
  background: rgba(35, 213, 213, 0.14);
  box-shadow: 0 0 0 1px rgba(35, 213, 213, 0.45) inset;
}
.tb .tb-kid:active { transform: scale(0.92); }
:global(:root[data-theme="light"]) .tb .tb-kid {
  background: transparent;
  box-shadow: none;
  color: #5b6472;
}
:global(:root[data-theme="light"]) .tb .tb-kid:hover {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent) inset;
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
  width: 32px;
  height: 26px;
  margin-right: 2px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s, background 0.15s, box-shadow 0.15s, transform 0.12s;
}
.tb-phone:hover {
  color: #23d5d5;
  background: rgba(35, 213, 213, 0.14);
  box-shadow: 0 0 0 1px rgba(35, 213, 213, 0.45) inset;
}
.tb-phone:active {
  transform: scale(0.92);
}

/* 分割线：区分业务入口与系统按钮 */
.tb-sep {
  width: 1px;
  height: 16px;
  margin-right: 4px;
  background: var(--border-color);
  flex-shrink: 0;
}

/* ---- 系统窗口控制按钮：44×36，悬停灰（关闭按钮的 X 同样是白色，不做红色） ---- */
.tb-ctl {
  width: 44px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-main);
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}
.tb-ctl:hover {
  background: rgba(255, 255, 255, 0.09);
  color: #fff;
}
.tb-ctl:active {
  background: rgba(255, 255, 255, 0.05);
}
.tb-ctl.close {
  margin-left: 2px;
  border-left: 1px solid var(--border-color);
  /* X 用常规文字色（深色主题下即白色），不再用红色 */
  color: var(--text-main);
}
.tb-ctl.close:hover {
  background: rgba(255, 255, 255, 0.09);
  color: #fff;
}
.tb-ctl.close:active {
  background: rgba(255, 255, 255, 0.05);
}

/* ---- 浅色主题（儿童模式 / 手动切换）：标题栏跟着变白，文字转深 ---- */
:global(:root[data-theme="light"]) .tb {
  background: linear-gradient(180deg, #ffffff, #f6f7f9);
  border-bottom-color: #e3e6eb;
}
:global(:root[data-theme="light"]) .tb-name {
  color: #1d1e20;
}
:global(:root[data-theme="light"]) .tb-phone {
  color: #5b6472;
}
:global(:root[data-theme="light"]) .tb-phone:hover {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent) inset;
}
:global(:root[data-theme="light"]) .tb-sep {
  background: rgba(0, 0, 0, 0.12);
}
:global(:root[data-theme="light"]) .tb-ctl {
  color: #3c424c;
}
:global(:root[data-theme="light"]) .tb-ctl:hover {
  background: rgba(0, 0, 0, 0.07);
  color: #111;
}
:global(:root[data-theme="light"]) .tb-ctl:active {
  background: rgba(0, 0, 0, 0.04);
}
:global(:root[data-theme="light"]) .tb-ctl.close {
  color: #3c424c;
}

/* ---- 儿童模式专属：白底 + 魔法主题色描边（换色即时生效） ---- */
:global(html[data-mode="kid"]) .tb {
  background: linear-gradient(180deg, #ffffff, #fffafb);
  border-bottom: 2px solid var(--kid-primary, #FFB6C1);
  box-shadow: 0 2px 10px var(--kid-primary-light, rgba(255, 182, 193, 0.22));
}
:global(html[data-mode="kid"]) .tb-name {
  color: #3a3040;
}
:global(html[data-mode="kid"]) .tb-ctl {
  color: #4a4050;
}
:global(html[data-mode="kid"]) .tb-ctl:hover {
  background: rgba(0, 0, 0, 0.06);
  color: #111;
}
</style>
