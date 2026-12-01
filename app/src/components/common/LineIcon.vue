<script setup lang="ts">
/**
 * 线性图标（内联 SVG，零依赖、零体积）。
 *
 * 为什么自己写而不用图标库：安装包体积是红线，图标库动辄几百 KB；
 * 全站需要的图标就几十个，直接把路径写在下面，打包后只多几 KB 源码。
 * 也因此不上任何字体图标（字体文件更重）。
 *
 * 用法：<LineIcon name="gift" />  /  <LineIcon name="zap" :size="14" />
 * 线宽统一 1.9（与控制坞原有内联图标一致，混排时粗细才齐），颜色跟随 currentColor。
 */
import { computed } from "vue";

/** 24×24 视口内的线条路径（描边风格，与系统级图标同一套观感） */
const ICONS: Record<string, string> = {
  // —— 动作 ——
  stop: '<rect x="5.5" y="5.5" width="13" height="13" rx="2.5" />',
  chip: '<rect x="5" y="8" width="14" height="11" rx="2" /><path d="M12 8V4M9 4h6M9 13h.01M15 13h.01M9 16h6" />',
  plus: '<path d="M12 5v14M5 12h14" />',
  close: '<path d="M6 6l12 12M18 6 6 18" />',
  check: '<path d="m5 12 5 5 9-10" />',
  more: '<circle cx="5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.9" fill="currentColor" stroke="none"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6" />',
  search: '<circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z" />',
  "git-merge": '<circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path d="M6 21V9a9 9 0 0 0 9 9" />',
  presentation: '<rect x="3" y="4" width="18" height="13" rx="2" /><path d="M3 9h18M9 21h6M12 17v4" />',
  split: '<path d="M12 3v6M12 9 6 15v6M12 9l6 6v6" />',
  plug: '<path d="M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0zM12 17v4" />',
  command: '<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z" />',
  image: '<rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="m21 15-4-4-8 8" />',
  crop: '<path d="M6 3v15a2 2 0 0 0 2 2h13M18 21V6a2 2 0 0 0-2-2H3" />',
  settings: '<circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" />',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" />',
  broom: '<path d="M14 3l7 7M11 6l7 7M4 21c2-6 6-9 10-8l-2 8c-3 1-6 1-8 0z" />',
  play: '<path d="M7 5v14l11-7z" />',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />',
  rocket: '<path d="M5 15c-1.3 1.3-1.5 5-1.5 5s3.7-.2 5-1.5M15 5c2.5-1 5-1 5-1s0 2.5-1 5l-6.5 6.5-4-4zM14 9h.01M9 15l-1.5-1.5c-.7-2.2 0-4 0-4s1.8-.7 4 0L13 11" />',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.5-2" />',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.6-1.9" />',
  send: '<path d="m3 11 18-8-8 18-2-8z" />',
  link: '<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7L12.5 20" />',
  chat: '<path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.6L4 20.5l1.5-4.4A8.5 8.5 0 1 1 21 11.5z" />',
  kid: '<circle cx="12" cy="13" r="7" /><path d="M12 6c0-1.6 1.4-2.6 3-2.2M9.5 12h.01M14.5 12h.01M9.5 15.2c1.6 1.4 3.4 1.4 5 0" />',

  // —— 对象 ——
  puzzle:
    '<path d="M19.4 7.9c0 .3.1.6.3.9l1.6 1.6c.5.5.7 1.1.7 1.7s-.2 1.2-.7 1.7l-1.6 1.6c-.2.2-.5.3-.8.3-.5-.1-.8-.5-1-.9a2.5 2.5 0 1 0-3.2 3.2c.4.2.8.5.9 1 0 .3-.1.6-.3.8l-1.6 1.6c-.5.5-1.1.7-1.7.7s-1.2-.2-1.7-.7l-1.6-1.6c-.2-.2-.6-.3-.9-.3-.5.1-.8.5-1 1a2.5 2.5 0 1 1-3.2-3.2c.5-.2.9-.5 1-1 0-.3-.1-.6-.3-.9l-1.6-1.6c-.5-.5-.7-1.1-.7-1.7s.2-1.2.7-1.7l1.5-1.5c.2-.2.6-.4.9-.3.5.1.9.5 1.1 1a2.5 2.5 0 1 0 3.3-3.3c-.5-.2-.9-.6-1-1.1 0-.3.1-.7.3-.9l1.5-1.5c.5-.5 1.1-.7 1.7-.7s1.2.2 1.7.7l1.6 1.6c.2.2.6.3.9.3.5-.1.8-.5 1-1a2.5 2.5 0 1 1 3.2 3.2c-.5.2-.9.5-1 1z" />',
  gift: '<rect x="3" y="8" width="18" height="4" rx="1" /><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7M7.5 8a2.5 2.5 0 0 1 0-5C9.5 3 11 5.5 12 8c1-2.5 2.5-5 4.5-5a2.5 2.5 0 0 1 0 5" />',
  globe: '<circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />',
  graduation: '<path d="M22 10 12 5 2 10l10 5 10-5z" /><path d="M6 12v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5" />',
  sparkle: '<path d="M12 3.5l1.7 4.1L18 9.3l-4.3 1.7L12 15l-1.7-4L6 9.3l4.3-1.7zM18 15.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z" />',
  lightbulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.3 1 2.2h5.2c0-.9.4-1.7 1-2.2A6 6 0 0 0 12 3z" />',
  swords: '<path d="M3.5 3.5 11 11M11 3.5 3.5 11M13 13l7.5 7.5M20.5 13 13 20.5" />',
  coins: '<circle cx="12" cy="12" r="8.5" /><path d="M12 8v8M9.5 10.5h5M9.5 13.5h5" />',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2" /><rect x="10" y="10" width="4" height="4" /><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 8.5 4 4 0 0 1 17 18z" />',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2" /><path d="M11 18h2" />',
  users: '<circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M17 13.6a6.5 6.5 0 0 1 4.5 6.4" />',
  book: '<path d="M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2zM4 19a2 2 0 0 1 2-2h14" />',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />',
  palette: '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.5-2s0-2 1.5-2h2a4 4 0 0 0 4-4c0-5.5-4-10-9-10z" /><circle cx="7.5" cy="11" r="1" /><circle cx="10.5" cy="7.5" r="1" /><circle cx="15" cy="7.5" r="1" />',
  volume: '<path d="M4 10v4h3l5 4V6L7 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" />',
  "volume-off": '<path d="M4 10v4h3l5 4V6L7 10zM16.5 9.5l5 5M21.5 9.5l-5 5" />',
  "arrow-left": '<path d="M19 12H5M11 6l-6 6 6 6" />',
  box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" />',
  save: '<path d="M5 4h11l3 3v13H5z" /><path d="M8 4v5h7V4M8 20v-6h8v6" />',
  wrench: '<path d="M15 6a4.5 4.5 0 0 0-6 5.5L3.5 17a2.1 2.1 0 0 0 3 3L12 14.7A4.5 4.5 0 0 0 17.5 8.7l-2.7 2.7-2.5-2.5z" />',
  download: '<path d="M12 3v12M7 10l5 5 5-5M4 19h16" />',
  upload: '<path d="M12 15V3M7 8l5-5 5 5M4 19h16" />',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7M3 4v4h4M12 7v5l3 2" />',
  key: '<circle cx="8" cy="15" r="4" /><path d="M11 12 20 3M16 7l3 3" />',
  home: '<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" /><rect x="4" y="14" width="6" height="6" rx="1" /><rect x="14" y="14" width="6" height="6" rx="1" />',
  sun: '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5" />',
  dot: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />',
};

const props = withDefaults(defineProps<{ name: string; size?: number; stroke?: number }>(), {
  size: 18,
  stroke: 1.9,
});
const body = computed(() => ICONS[props.name] ?? ICONS.dot);
</script>

<template>
  <svg
    class="line-ico"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="stroke"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    v-html="body"
  />
</template>

<style scoped>
.line-ico { flex-shrink: 0; display: inline-block; vertical-align: middle; }
</style>
