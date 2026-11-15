<script setup lang="ts">
/**
 * 窗口标题栏（V8.0 刘总产品体验优化 · 顶栏快捷入口）
 *
 * 配合 tauri.conf.json `titleBarStyle: "Overlay"`：系统标题栏被隐藏，
 * 但原生窗口控制按钮（最小化 - / 最大化 □ / 关闭 ×）仍由系统悬浮在右上角。
 * 本组件占据窗口顶部「原生标题栏」高度带（与 - □ × 同一水平线）：
 *   - 透明背景 + 无标题文字 + 无边框：不再画成一条内容工具栏，
 *     视觉上只是窗口顶部原生标题栏区域（不额外「占一行」）；
 *   - 整条可拖拽（data-tauri-drag-region）+ 双击最大化/还原；
 *   - 右端（原生按钮左侧）放 📱 手机远控快捷入口 + 竖向分割线 |；
 *   - 右侧预留 ~140px 空间避开悬浮的系统 - □ × 按钮。
 * 点击 📱 → emit("open-mobile")，由父级打开扩展中心并定位【手机遥控】Tab。
 */
import { getCurrentWindow } from "@tauri-apps/api/window";

const emit = defineEmits<{ "open-mobile": [] }>();

function openMobile() {
  emit("open-mobile");
}

/** 双击最大化/还原（Overlay 下系统标题栏隐藏，需自绘拖拽时保留该交互） */
async function toggleMax() {
  try {
    await getCurrentWindow().toggleMaximize();
  } catch {
    /* 权限缺失/平台不支持时静默 */
  }
}
</script>

<template>
  <div class="tb" data-tauri-drag-region @dblclick="toggleMax">
    <!-- 仅右上角：📱 手机远控快捷入口 + 竖向分割线，其余区域透明（原生标题栏带，无内容行） -->
    <div class="tb-right" data-tauri-drag-region>
      <button class="tb-phone" title="手机远控" aria-label="手机远控" @click.stop="openMobile" @mousedown.stop>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="7" y="3" width="10" height="18" rx="2.5" />
          <path d="M11 17.5h2" />
        </svg>
      </button>
      <!-- 竖向分割线：区分快捷入口与原生窗口控制按钮区 -->
      <span class="tb-sep" data-tauri-drag-region></span>
    </div>
  </div>
</template>

<style scoped>
/* 原生标题栏带：透明、无文字、无边框——只在右上角放 📱 + 分隔线，
   视觉上不占用「另一行」，只是窗口顶部原生按钮所在的那条高度带 */
.tb {
  display: flex;
  align-items: center;
  justify-content: flex-end; /* 📱 推到右端（原生按钮左侧） */
  height: 34px;
  /* 右侧预留系统悬浮按钮区（最小化/最大化/关闭约 138px），📱 与分割线在按钮左侧 */
  padding-right: 140px;
  background: transparent;
  border-bottom: none;
  user-select: none;
  -webkit-user-select: none;
  flex-shrink: 0;
}
.tb-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
/* 📱 图标：悬停青色高亮（科技感），对齐深色赛博风格 */
.tb-phone {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted, #8aa0c0);
  cursor: pointer;
  transition: color 0.15s, background 0.15s, transform 0.12s;
}
.tb-phone:hover {
  color: #23d5d5;
  background: rgba(35, 213, 213, 0.14);
  box-shadow: 0 0 0 1px rgba(35, 213, 213, 0.45) inset;
}
.tb-phone:active {
  transform: scale(0.92);
}
/* 竖向分割线 */
.tb-sep {
  width: 1px;
  height: 16px;
  background: var(--border-color, rgba(255, 255, 255, 0.12));
  flex-shrink: 0;
}
</style>
