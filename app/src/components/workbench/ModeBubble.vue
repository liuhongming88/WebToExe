<template>
  <!-- 会话用途切换：一颗按钮直接切「聊天 / 编程」，不弹层、不带文字。
       图标表示「点它去哪里」：当前是聊天 → 显示 💻（点它去编程）；当前是编程 → 显示 💬（点它回聊天）。
       聊天模式下整条底部坞只剩这一颗按钮，不再挂一排语音/截屏/编译图标。 -->
  <button
    class="mb-bubble"
    :class="{ chat: mode.isChat }"
    :title="
      mode.isChat
        ? '切到编程生成：复制代码自动进预览，再问你要不要编译'
        : '切回聊天咨询：网页只当聊天助手，不抓代码、不自动编译'
    "
    :aria-label="mode.isChat ? '切换到编程生成' : '切换到聊天咨询'"
    @click.stop="toggle"
  >
    <span class="mb-emoji" aria-hidden="true">{{ mode.isChat ? "💻" : "💬" }}</span>
    <span class="mb-tail" aria-hidden="true"></span>
  </button>
</template>

<script setup lang="ts">
import { useSessionModeStore } from "../../stores/sessionMode";
import { useLogStore } from "../../stores/log";
import { useToastStore } from "../../stores/toast";

const mode = useSessionModeStore();
const toast = useToastStore();

/** 一次点击直接切到另一个模式，不再让用户先开弹层再选 */
function toggle() {
  const next = mode.isChat ? "build" : "chat";
  mode.setMode(next);
  const label = next === "chat" ? "聊天咨询" : "编程生成";
  useLogStore().push("SYS", `[会话模式] 已切换到「${label}」`);
  toast.push(
    next === "chat"
      ? "已切到聊天咨询：网页只聊天，不抓代码、不自动编译"
      : "已切到编程生成：复制代码会自动进预览，再问你要不要编译",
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
  color: #dce8ff;
}
/* 编程模式（图标是 💬=可回聊天）：亮蓝描边，提示「现在动代码」 */
.mb-bubble:not(.chat) {
  border-color: rgba(91, 157, 255, 0.55);
  background: rgba(91, 157, 255, 0.14);
  color: #9ec5ff;
}
.mb-emoji {
  font-size: 15px;
  line-height: 1;
}
/* 气泡尾巴：让按钮读起来像「对话气泡」而不是普通圆钮 */
.mb-tail {
  position: absolute;
  left: 7px;
  bottom: -4px;
  width: 8px;
  height: 8px;
  background: inherit;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  transform: rotate(-45deg);
  border-bottom-left-radius: 2px;
}
</style>
