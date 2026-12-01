<template>
  <div class="agent-log">
    <!-- 上半区：对话气泡（chat.bubbles，user/ai 分离） -->
    <div class="chat-section" ref="chatContainer" @scroll.passive="onChatScroll">
      <div v-if="!chatBubbles.length" class="empty">等待对话...</div>
      <div v-for="bubble in chatBubbles" :key="bubble.id" :class="['bubble-row', bubble.role]">
        <div class="bubble-avatar">{{ bubble.role === 'user' ? '👤' : '🤖' }}</div>
        <div class="bubble-content">
          <div class="bubble-text">{{ bubble.text }}</div>
          <div class="bubble-time">{{ formatTime(bubble.ts) }}</div>
        </div>
      </div>
    </div>
    
    <!-- 下半区：系统日志（log.entries），可折叠 -->
    <div class="log-section">
      <div class="log-toggle" @click="logOpen = !logOpen">
        <span class="log-toggle-text">系统日志（{{ logEntries.length }}）</span>
        <span class="log-toggle-icon">{{ logOpen ? '▾' : '▸' }}</span>
      </div>
      <div v-if="logOpen" class="log-entries" ref="logContainer" @scroll.passive="onLogScroll">
        <div v-if="!logEntries.length" class="empty">等待任务...</div>
        <div
          v-for="(row, idx) in rows"
          :key="idx"
          :class="['log-line', row.type]"
        >
          <span class="time">[{{ row.timeText }}]</span>
          <span v-if="row.role" class="role">[{{ row.role }}]</span>
          <span class="msg">{{ row.message }}</span>
          <span v-if="row.pluginId" class="plugin-badge" :title="`由插件 ${row.pluginId} 调度`">🧩 {{ row.pluginId }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue';
import { useTaskStore } from '../stores/taskStore';
import { useLogStore } from '../stores/log';
import { useChatStore } from '../stores/chat';
import { useLayoutStore } from '../stores/layout';

// 面板数据源双通道：
//   ① 对话气泡区（上半）：渲染 chat.bubbles（user/ai/status），像微信一样分左右
//   ② 系统日志区（下半，可折叠）：渲染 log.entries 或任务日志，透明执行过程
interface Row {
  type: string;
  timeText: string;
  role?: string;
  message: string;
  pluginId?: string;
}

const taskStore = useTaskStore();
const logStore = useLogStore();
const chat = useChatStore();
const layout = useLayoutStore();
const task = computed(() => taskStore.activeTask);
// 主脑 update_plan 维护的任务清单（orchestrator://plan_todo 驱动），日志流顶部渲染
const plan = computed(() => task.value?.plan ?? []);
const planMark = (status: string) => (status === 'done' ? '✅' : status === 'in_progress' ? '▶️' : '○');

const formatTime = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

// 对话气泡
const chatBubbles = computed(() => chat.bubbles);

// 系统日志
const logOpen = computed({
  get: () => layout.showLog,
  set: (v) => { layout.showLog = v; }
});
const logEntries = computed(() => {
  if (task.value) {
    return task.value.logs.map((l) => ({
      type: l.type,
      timeText: formatTime(l.timestamp),
      role: l.role,
      message: l.message,
      pluginId: l.pluginId,
    }));
  }
  return logStore.entries.slice(-40).map((e) => ({
    type: LEVEL_TO_TYPE[e.level] || 'info',
    timeText: e.time,
    role: e.tag,
    message: e.text,
    pluginId: undefined,
  }));
});

const LEVEL_TO_TYPE: Record<string, string> = {
  info: 'info',
  ok: 'success',
  warn: 'action',
  err: 'error',
};

const rows = computed<Row[]>(() => logEntries.value);

// 对话气泡自动滚动
const chatContainer = ref<HTMLElement>();
const chatStick = ref(true);
function onChatScroll() {
  const el = chatContainer.value;
  if (!el) return;
  chatStick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}
watch(
  () => chatBubbles.value.length,
  () => {
    if (!chatStick.value) return;
    if (raf) return;
    raf = requestAnimationFrame(async () => {
      raf = 0;
      await nextTick();
      const el = chatContainer.value;
      if (el) el.scrollTop = el.scrollHeight;
    });
  },
);

// 系统日志自动滚动
const logContainer = ref<HTMLElement>();
const logStick = ref(true);
function onLogScroll() {
  const el = logContainer.value;
  if (!el) return;
  logStick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}
let raf = 0;
watch(
  () => rows.value.length,
  () => {
    if (!logStick.value || !logOpen.value) return;
    if (raf) return;
    raf = requestAnimationFrame(async () => {
      raf = 0;
      await nextTick();
      const el = logContainer.value;
      if (el) el.scrollTop = el.scrollHeight;
    });
  },
);
</script>

<style scoped>
.agent-log {
  flex: 1;
  display: flex;
  flex-direction: column;
  background: #111;
  overflow: hidden;
  font-family: monospace;
  font-size: 13px;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: #3a3a3a #111;
}
.agent-log::-webkit-scrollbar { width: 10px; }
.agent-log::-webkit-scrollbar-track { background: #111; }
.agent-log::-webkit-scrollbar-thumb { background: #3a3a3a; border-radius: 6px; border: 2px solid #111; }
.agent-log::-webkit-scrollbar-thumb:hover { background: #4d4d4d; }
.empty { color: #555; text-align: center; margin-top: 20px; }

/* 对话气泡区（上半，占 60% 高度） */
.chat-section {
  flex: 0 0 60%;
  overflow-y: auto;
  padding: 12px;
  border-bottom: 1px solid #333;
}
.bubble-row {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
  align-items: flex-start;
}
.bubble-row.user {
  flex-direction: row-reverse;
}
.bubble-avatar {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: #2a2a2a;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
}
.bubble-content {
  max-width: 70%;
  padding: 8px 12px;
  border-radius: 12px;
  background: #1e1e1e;
}
.bubble-row.user .bubble-content {
  background: #0d47a1;
}
.bubble-row.ai .bubble-content {
  background: #1b5e20;
}
.bubble-text {
  color: #e0e0e0;
  line-height: 1.5;
  word-break: break-word;
}
.bubble-time {
  margin-top: 4px;
  font-size: 11px;
  color: #888;
}

/* 系统日志区（下半，可折叠，占 40% 高度） */
.log-section {
  flex: 0 0 40%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.log-toggle {
  flex-shrink: 0;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  background: #1a1a1a;
  border-bottom: 1px solid #333;
  cursor: pointer;
  user-select: none;
}
.log-toggle:hover {
  background: #222;
}
.log-toggle-text {
  color: #aaa;
  font-size: 12px;
}
.log-toggle-icon {
  color: #aaa;
  font-size: 14px;
}
.log-entries {
  flex: 1;
  overflow-y: auto;
  padding: 8px 12px;
}
.log-line {
  margin-bottom: 4px;
  line-height: 1.5;
}
.log-line .time {
  color: #666;
  margin-right: 6px;
}
.log-line .role {
  color: #888;
  margin-right: 6px;
}
.log-line .msg {
  color: #ccc;
}
.log-line.info .msg { color: #ccc; }
.log-line.success .msg { color: #4caf50; }
.log-line.action .msg { color: #ff9800; }
.log-line.error .msg { color: #f44336; }
.plugin-badge {
  margin-left: 6px;
  padding: 2px 6px;
  background: #2a2a2a;
  border-radius: 4px;
  font-size: 11px;
  color: #888;
}
</style>
