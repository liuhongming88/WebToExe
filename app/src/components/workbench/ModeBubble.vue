<template>
  <div class="mb-wrap">
    <!-- 气泡按钮：一个入口切换「聊天 / 编程」，与「专业/儿童/开发者」正交 -->
    <button
      class="mb-bubble"
      :class="{ chat: mode.isChat, open }"
      :title="mode.isChat ? '当前：聊天咨询（不抓代码、不自动编译）— 点击切换' : '当前：编程生成（剪贴板代码进预览，按需编译）— 点击切换'"
      aria-label="切换聊天 / 编程"
      @click.stop="open = !open"
    >
      <span class="mb-emoji" aria-hidden="true">{{ mode.isChat ? "💬" : "⚙" }}</span>
      <span class="mb-tail" aria-hidden="true"></span>
    </button>

    <div v-if="open" class="mb-pop" @click.stop>
      <div class="mb-head">这次要做什么</div>
      <button class="mb-item" :class="{ active: mode.isChat }" @click="pick('chat')">
        <span class="mb-ico">💬</span>
        <span class="mb-txt">
          <b>聊天咨询</b>
          <i>网页只当聊天助手：不抓代码、不自动编译</i>
        </span>
      </button>
      <button class="mb-item" :class="{ active: mode.isBuild }" @click="pick('build')">
        <span class="mb-ico">⚙</span>
        <span class="mb-txt">
          <b>编程生成</b>
          <i>复制代码自动进预览，问你要不要编译</i>
        </span>
      </button>
      <div class="mb-foot">提示：编程模式下可收起网页，只留思考与代码</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { useSessionModeStore, type SessionMode } from "../../stores/sessionMode";
import { useToastStore } from "../../stores/toast";
import { useLogStore } from "../../stores/log";

const mode = useSessionModeStore();
const toast = useToastStore();
const open = ref(false);

function pick(m: SessionMode) {
  open.value = false;
  if (mode.mode === m) return;
  mode.setMode(m);
  const label = m === "chat" ? "聊天咨询" : "编程生成";
  useLogStore().push("SYS", `[会话模式] 已切换到「${label}」`);
  toast.push(
    m === "chat"
      ? "已切到聊天咨询：网页只聊天，不抓代码、不自动编译"
      : "已切到编程生成：复制代码会自动进预览，再问你要不要编译",
    3500,
  );
}

/** 点空白处收起弹层：捕获阶段关闭，避免被网页矩形的指针事件吃掉 */
function onDocDown(e: MouseEvent) {
  if (!open.value) return;
  const el = e.target as HTMLElement | null;
  if (el && el.closest && el.closest(".mb-wrap")) return;
  open.value = false;
}
onMounted(() => document.addEventListener("mousedown", onDocDown, true));
onUnmounted(() => document.removeEventListener("mousedown", onDocDown, true));
</script>

<style scoped>
.mb-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.mb-bubble {
  position: relative;
  width: 32px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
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
/* 编程模式：亮蓝描边，一眼看出「现在会动代码」 */
.mb-bubble:not(.chat) {
  border-color: rgba(91, 157, 255, 0.55);
  background: rgba(91, 157, 255, 0.14);
  color: #9ec5ff;
}
.mb-bubble.open {
  box-shadow: 0 0 0 2px rgba(91, 157, 255, 0.25);
}
.mb-emoji {
  font-size: 15px;
  line-height: 1;
}
/* 气泡尾巴：让按钮读起来像「对话气泡」而不是普通圆钮 */
.mb-tail {
  position: absolute;
  left: 6px;
  bottom: -4px;
  width: 8px;
  height: 8px;
  background: inherit;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  transform: rotate(-45deg);
  border-bottom-left-radius: 2px;
}

.mb-pop {
  position: absolute;
  left: 0;
  bottom: 42px;
  width: 268px;
  padding: 8px;
  border-radius: 10px;
  background: #1b1f27;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
  z-index: 60;
}
.mb-head {
  font-size: 11px;
  color: #8b93a3;
  padding: 2px 6px 6px;
}
.mb-item {
  display: flex;
  gap: 9px;
  width: 100%;
  text-align: left;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: #d5dbe6;
  cursor: pointer;
}
.mb-item:hover {
  background: rgba(255, 255, 255, 0.06);
}
.mb-item.active {
  border-color: rgba(91, 157, 255, 0.5);
  background: rgba(91, 157, 255, 0.12);
}
.mb-ico {
  font-size: 15px;
  line-height: 1.2;
}
.mb-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mb-txt b {
  font-size: 12.5px;
  font-weight: 600;
}
.mb-txt i {
  font-size: 11px;
  font-style: normal;
  color: #8b93a3;
  line-height: 1.35;
}
.mb-foot {
  margin-top: 4px;
  padding: 6px 6px 2px;
  font-size: 10.5px;
  color: #6f7787;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}
</style>
