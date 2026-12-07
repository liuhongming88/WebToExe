<script setup lang="ts">
// 网页实时预览面板：把项目里的 HTML 直接跑起来看效果，不用先编译成 exe。
//
// 实现要点：
// - iframe 走 Tauri asset 协议直读磁盘文件（相对路径的 css/js/图片天然可用），
//   每次刷新换一个 rev 查询参数，避免 WebView 复用旧文档缓存；
// - 定时用 list_project_files 的 mtime 算指纹，项目一变就自动刷新（AI 写盘 / 手动保存都算）；
// - 面板不可见、窗口最小化、自动刷新关闭时不轮询，避免后台空转。
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useLivePreviewStore } from "../../stores/livePreview";
import { useProjectStore } from "../../stores/project";
import { useLayoutStore } from "../../stores/layout";
import { useBuildStore } from "../../stores/build";
import { api } from "../../api/invoke";
import {
  formatRefreshAt,
  joinPreviewPath,
  withCacheBust,
} from "../../utils/livePreview";

const st = useLivePreviewStore();
const project = useProjectStore();
const layout = useLayoutStore();
const build = useBuildStore();

/** 轮询间隔：足够快（改完几乎立刻看到），又不至于把 CPU 占满 */
const POLL_MS = 1500;

let timer: number | undefined;
/** 正在刷新时不要叠加轮询请求 */
let polling = false;

const src = computed(() => {
  if (!st.root || !st.entry) return "";
  return withCacheBust(convertFileSrc(joinPreviewPath(st.root, st.entry)), st.rev);
});

const visible = computed(() => layout.showCode && layout.codeView === "preview");

const statusText = computed(() => {
  if (st.scanning) return "正在扫描项目…";
  return formatRefreshAt(st.lastRefreshAt);
});

/** 立即刷新：换 rev 让 iframe 重建（同时击穿文档缓存） */
function reload() {
  st.reload();
}

async function tick() {
  if (!st.auto || !visible.value || polling) return;
  if (typeof document !== "undefined" && document.hidden) return;
  polling = true;
  try {
    if (await st.poll()) st.reload();
  } finally {
    polling = false;
  }
}

function startTimer() {
  stopTimer();
  timer = window.setInterval(tick, POLL_MS);
}

function stopTimer() {
  if (timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

function onPick(e: Event) {
  st.selectEntry((e.target as HTMLSelectElement).value);
}

async function openInBrowser() {
  if (!st.root || !st.entry) return;
  try {
    // 交给系统默认程序（.html 通常就是默认浏览器）
    await api.openLocalPath(joinPreviewPath(st.root, st.entry));
  } catch {
    /* 打开失败不影响面板内预览 */
  }
}

function backToCode() {
  layout.setCodeView("code");
}

onMounted(async () => {
  await st.scan(project.root);
  if (st.entry && !st.lastRefreshAt) st.reload();
  startTimer();
});

onBeforeUnmount(stopTimer);

// 切项目：重新扫描入口（旧项目的预览不能留在新项目上）
watch(
  () => project.root,
  async (root) => {
    await st.scan(root);
    if (st.entry) st.reload();
  },
);

// 面板从隐藏变可见：立刻补一次扫描（隐藏期间不轮询，可能已经改了很多）
watch(visible, async (on) => {
  if (!on) return;
  await st.scan(project.root);
  if (st.entry) st.reload();
});

// 编译结束（产物更新）后刷新一次：预览始终反映最新落盘内容
watch(
  () => build.busy,
  (busy, prev) => {
    if (prev && !busy && st.auto && st.entry) st.reload();
  },
);
</script>

<template>
  <div class="lp">
    <div class="lp-bar">
      <button class="lp-btn back" title="回到代码编辑器" @click="backToCode">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M15 18l-6-6 6-6" />
        </svg>
        代码
      </button>
      <span class="lp-title">网页预览</span>
      <select
        v-if="st.candidates.length"
        class="lp-select"
        :value="st.entry"
        title="选择要预览的 HTML 入口"
        @change="onPick"
      >
        <option v-for="c in st.candidates" :key="c" :value="c">{{ c }}</option>
      </select>
      <span class="lp-flex"></span>
      <label
        class="lp-auto"
        title="项目文件（HTML/CSS/JS）一有改动就自动刷新预览；关闭后只能手动刷新"
      >
        <input type="checkbox" :checked="st.auto" @change="st.setAuto(!st.auto)" />
        自动刷新
      </label>
      <button
        class="lp-btn"
        :disabled="!st.ready"
        title="立即刷新预览"
        @click="reload"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 12a9 9 0 11-2.6-6.4M21 3v6h-6" />
        </svg>
      </button>
      <button
        class="lp-btn"
        :disabled="!st.ready"
        title="用系统默认浏览器打开这个 HTML（适合看真实窗口尺寸/调试）"
        @click="openInBrowser"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14 3h7v7M21 3l-9 9" />
          <path d="M19 14v5a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h5" />
        </svg>
      </button>
    </div>

    <div class="lp-body">
      <div v-if="!project.root" class="lp-empty">
        <p class="t">还没有选择项目</p>
        <p class="d">先选一个项目目录，这里会直接预览它的网页（H5 / 静态站 / 前端页面），改完即看，不用编译。</p>
      </div>
      <div v-else-if="st.error" class="lp-empty">
        <p class="t">读取项目失败</p>
        <p class="d">{{ st.error }}</p>
      </div>
      <div v-else-if="!st.entry" class="lp-empty">
        <p class="t">项目里还没有 .html 文件</p>
        <p class="d">生成网页后这里会自动出现预览；也可以手动往项目里放一个 index.html。</p>
      </div>
      <template v-else>
        <iframe
          :key="st.rev"
          class="lp-frame"
          :src="src"
          :title="`网页预览：${st.entry}`"
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
          referrerpolicy="no-referrer"
        ></iframe>
      </template>
    </div>

    <div v-if="st.entry" class="lp-status">
      <span class="dot" :class="{ on: st.auto }"></span>
      <span class="txt">{{ st.auto ? "自动刷新" : "手动刷新" }} · {{ statusText }}</span>
      <span class="lp-flex"></span>
      <span class="path" :title="st.entry">{{ st.entry }}</span>
    </div>
  </div>
</template>

<style scoped>
.lp {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-base);
}
.lp-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-base);
  flex: 0 0 auto;
}
.lp-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-main);
  white-space: nowrap;
}
.lp-select {
  max-width: 46%;
  font-size: 11.5px;
  color: var(--text-main);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  padding: 2px 6px;
  outline: none;
}
.lp-flex {
  flex: 1;
  min-width: 0;
}
.lp-auto {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
.lp-auto input {
  margin: 0;
  accent-color: var(--accent);
}
.lp-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
  color: var(--text-main);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.lp-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.lp-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.lp-body {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  background: #fff;
}
.lp-frame {
  flex: 1;
  width: 100%;
  height: 100%;
  border: 0;
  background: #fff;
}
.lp-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
  color: var(--text-muted);
  background: var(--bg-base);
}
.lp-empty .t {
  margin: 0;
  font-size: 13px;
  color: var(--text-main);
}
.lp-empty .d {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  max-width: 320px;
}
.lp-status {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-top: 1px solid var(--border-color);
  background: var(--bg-base);
  font-size: 11px;
  color: var(--text-muted);
  flex: 0 0 auto;
}
.lp-status .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #8a8f98;
}
.lp-status .dot.on {
  background: #3ecf8e;
  box-shadow: 0 0 6px rgba(62, 207, 142, 0.7);
}
.lp-status .path {
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
