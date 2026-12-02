<script setup lang="ts">
/**
 * 💬 网页 AI 入口（标题栏，手机图标左边）。
 *
 * 为什么放标题栏：网页在「一套编程」里退化成一个插件——点 💬 回聊天、把网页放回来；
 * 切站点（豆包 / DeepSeek / 通义 / 自己加的网页）和「粘贴网址当插件插入」都在同一个面板里。
 * 这两样原先挂在底部控制坞的「编程模式」分支上，而日常只会落在开发者终端或聊天态，
 * 那个分支正常使用时根本进不去，于是按钮等于丢了。标题栏两种状态下都在，所以放这里。
 *
 * 交互：
 *   - 点 💬 弹面板；点面板外面收起。
 *   - 面板里「进入网页对话」= 退出开发者终端 + 会话切到聊天（网页放回来）。
 *   - 在终端态选了站点 / 加了网址：自动进入网页对话，让选中的页面直接露脸；
 *     已经在网页对话里就只切换，不打断。
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import SiteManager from "./SiteManager.vue";
import LineIcon from "../common/LineIcon.vue";
import { useAgentStore } from "../../stores/agent";
import { useDevmodeStore } from "../../stores/devmode";
import { useLogStore } from "../../stores/log";
import { useSessionModeStore } from "../../stores/sessionMode";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const emit = defineEmits<{ close: [] }>();

const agent = useAgentStore();
const dev = useDevmodeStore();
const mode = useSessionModeStore();
const toast = useToastStore();
const webchat = useWebchatStore();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

/** 网页此刻是否露脸：聊天态，且没有被开发者终端接管 */
const webVisible = computed(() => mode.isChat && !dev.enabled);

const siteLabel = computed(() => (agent.pinnedSite ? webchat.currentSiteName : "Auto（智能路由）"));

const title = computed(() =>
  webVisible.value
    ? "网页 AI：切换站点 / 添加网址（豆包 · DeepSeek · 通义，或自己加的网页）"
    : "网页 AI：回网页对话 · 切换站点 / 添加网址",
);

function close() {
  open.value = false;
  emit("close");
}

function toggle() {
  if (open.value) close();
  else open.value = true;
}

/** 点面板外面收起（捕获阶段监听，不受面板内部 stop 冒泡影响） */
function onDocDown(e: MouseEvent) {
  if (root.value && !root.value.contains(e.target as Node)) close();
}
watch(open, (v) => {
  if (v) document.addEventListener("mousedown", onDocDown, true);
  else document.removeEventListener("mousedown", onDocDown, true);
});
onBeforeUnmount(() => document.removeEventListener("mousedown", onDocDown, true));

/** 进入网页对话：会话切到聊天 + 退出开发者终端（主布局负责把网页放回来） */
function enterChat() {
  if (mode.isBuild) mode.setMode("chat");
  if (dev.enabled) dev.setEnabled(false);
  useLogStore().push("SYS", "[会话模式] 已切换到「聊天咨询」");
  toast.push("已切到网页对话：\n网页只聊天，不抓代码、不自动编译", 3000);
  close();
}

/** 站点面板里选了站点或加完网址：终端态直接进网页对话，让选中的页面露脸 */
function onPicked() {
  if (webVisible.value) close();
  else enterChat();
}
</script>

<template>
  <div ref="root" class="wce" @mousedown.stop>
    <button
      class="wce-btn"
      :class="{ open }"
      type="button"
      :title="title"
      aria-label="网页 AI"
      :aria-expanded="open"
      @click.stop="toggle"
    >
      <LineIcon name="chat" :size="15" />
    </button>

    <div v-if="open" class="wce-pop" role="dialog" aria-label="网页 AI">
      <button v-if="!webVisible" class="wce-go" type="button" @click.stop="enterChat">
        <LineIcon name="chat" :size="15" />
        <span>进入网页对话</span>
      </button>
      <div class="wce-cur" :title="siteLabel">当前：{{ siteLabel }}</div>
      <SiteManager @close="close" @picked="onPicked" />
    </div>
  </div>
</template>

<style scoped>
.wce {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
  margin-right: 2px;
}
/* 与右侧手机图标同尺寸同悬停反馈 */
.wce-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 26px;
  border: none;
  border-radius: var(--r-sm, 8px);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s, background 0.15s, box-shadow 0.15s, transform 0.12s;
}
.wce-btn:hover,
.wce-btn.open {
  color: var(--accent);
  background: rgba(35, 213, 213, 0.14);
  box-shadow: 0 0 0 1px rgba(35, 213, 213, 0.45) inset;
}
.wce-btn:active {
  transform: scale(0.92);
}

/* 下拉面板：贴着标题栏下沿、右对齐按钮；底色与描边走主题变量（浅色 / 深色都成立） */
.wce-pop {
  position: absolute;
  top: calc(100% + 9px);
  right: 0;
  z-index: 2;
  width: 300px;
  max-height: 70vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--r-sm, 8px);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  text-align: left;
  /* 标题栏整条禁止选中（防止拖动时高亮），面板里要输网址，必须恢复可选中 */
  user-select: text;
  -webkit-user-select: text;
}
.wce-go {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--r-sm, 8px);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-size: var(--fs-13);
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.wce-go:hover {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent) inset;
}
.wce-cur {
  padding: 4px 6px 6px;
  font-size: var(--fs-12);
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 站点面板原本是「从坞向上弹出」的定位，嵌进这里后改成文档流，外观由外层统一 */
.wce-pop :deep(.site-pop) {
  position: static;
  width: auto;
  max-height: 320px;
  border: none;
  box-shadow: none;
  background: transparent;
}

:global(:root[data-theme="light"] .wce-btn) {
  color: #5b6472;
}
:global(:root[data-theme="light"] .wce-btn:hover),
:global(:root[data-theme="light"] .wce-btn.open) {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent) inset;
}
:global(:root[data-theme="light"] .wce-pop) {
  box-shadow: 0 12px 32px rgba(20, 30, 50, 0.18);
}
</style>
