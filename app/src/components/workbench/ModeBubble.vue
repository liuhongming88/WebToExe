<template>
  <!-- 会话用途切换：一颗按钮直接切「聊天 / 编程」，不弹层、不带文字。
       图标表示「点它去哪里」：当前是聊天 → 显示 💻（点它去编程）；当前是编程 → 显示 💬（点它回聊天）。
       聊天模式下整条底部坞只剩这一颗按钮，不再挂一排语音/截屏/编译图标。 -->
  <button
    class="mb-bubble"
    :class="{ chat: mode.isChat }"
    :title="
      mode.isChat
        ? '切到编程生成：直接进开发者终端，网页隐藏，API 默认走内置免费池'
        : '切回聊天咨询：网页只当聊天助手，不抓代码、不自动编译'
    "
    :aria-label="mode.isChat ? '切换到编程生成' : '切换到聊天咨询'"
    @click.stop="toggle"
  >
    <span class="mb-emoji" aria-hidden="true">{{ mode.isChat ? "💻" : "💬" }}</span>
  </button>
</template>

<script setup lang="ts">
import { useSessionModeStore } from "../../stores/sessionMode";
import { useDevmodeStore } from "../../stores/devmode";
import { useLogStore } from "../../stores/log";
import { useToastStore } from "../../stores/toast";

const mode = useSessionModeStore();
const dev = useDevmodeStore();
const toast = useToastStore();

/** 一次点击直接切到另一个模式：
 *  聊天 → 网页（豆包）显示、退出开发者终端；
 *  编程 → 直接进开发者终端（DevTerminal，网页隐藏，API 默认走内置免费池）。 */
function toggle() {
  const next = mode.isChat ? "build" : "chat";
  mode.setMode(next);
  dev.setEnabled(next === "build");
  const label = next === "chat" ? "聊天咨询" : "编程生成";
  useLogStore().push("SYS", `[会话模式] 已切换到「${label}」`);
  toast.push(
    next === "chat"
      ? "已切到聊天咨询：\n网页只聊天，不抓代码、不自动编译"
      : "已切到编程生成：\n进入开发者终端，代码由 API 生成（默认走内置免费池）",
    3000,
  );
}
</script>

<style scoped>
.mb-bubble {
  position: relative;
  width: 34px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cfd6e4;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.mb-bubble:hover {
  background: rgba(91, 157, 255, 0.16);
  border-color: rgba(91, 157, 255, 0.5);
  color: var(--t1);
}
/* 编程模式（图标是 💬=可回聊天）：亮蓝描边，提示「现在动代码」 */
.mb-bubble:not(.chat) {
  border-color: rgba(91, 157, 255, 0.55);
  background: rgba(91, 157, 255, 0.14);
  color: var(--t2);
}
.mb-emoji {
  font-size: 15px;
  line-height: 1;
}
</style>
