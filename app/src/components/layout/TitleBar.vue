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
import { onMounted, onUnmounted, ref } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";

const emit = defineEmits<{ "open-mobile": [] }>();

const win = getCurrentWindow();
/** 最大化态：用于切换「最大化 □ / 还原 ❐」图标 */
const maximized = ref(false);
let unlisten: (() => void) | null = null;

async function syncMaximized() {
  try {
    maximized.value = await win.isMaximized();
  } catch {
    /* 权限缺失/平台不支持时保持默认 */
  }
}

onMounted(async () => {
  await syncMaximized();
  try {
    unlisten = await win.onResized(() => void syncMaximized());
  } catch {
    /* 监听失败不影响按钮本身 */
  }
});

onUnmounted(() => {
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
    </div>

    <div class="tb-spacer"></div>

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
    <button class="tb-ctl close" type="button" title="关闭" aria-label="关闭" @click.stop="closeWin" @mousedown.stop>
      <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.1">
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
  background: linear-gradient(180deg, #171a22, #12141b);
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  user-select: none;
  -webkit-user-select: none;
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
  font-size: 10px;
  font-weight: 700;
  color: #0b0d12;
  background: linear-gradient(135deg, #23d5d5, #4f8ef7);
  box-shadow: 0 0 8px rgba(35, 213, 213, 0.35);
}
.tb-name {
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.2px;
  color: #cfd8e6;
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
  color: #8aa0c0;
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
  background: rgba(255, 255, 255, 0.12);
  flex-shrink: 0;
}

/* ---- 系统窗口控制按钮：44×36，悬停灰、关闭悬停红（对齐 Windows 习惯） ---- */
.tb-ctl {
  width: 44px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  color: #c8d4e6;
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
.tb-ctl.close:hover {
  background: #e81123;
  color: #fff;
}
.tb-ctl.close:active {
  background: #c50f1f;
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
  color: #4d6bfe;
  background: rgba(77, 107, 254, 0.1);
  box-shadow: 0 0 0 1px rgba(77, 107, 254, 0.32) inset;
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
</style>
