<template>
  <div class="agent-log" ref="logContainer">
    <div v-if="!task" class="empty">等待任务...</div>
    <div
      v-for="(log, idx) in task?.logs"
      :key="idx"
      :class="['log-line', log.type]"
    >
      <span class="time">[{{ formatTime(log.timestamp) }}]</span>
      <span v-if="log.role" class="role">[{{ log.role }}]</span>
      <span class="msg">{{ log.message }}</span>
      <span v-if="log.pluginId" class="plugin-badge" :title="`由插件 ${log.pluginId} 调度`">🧩 {{ log.pluginId }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue';
import { useTaskStore } from '../stores/taskStore';
const taskStore = useTaskStore();
const task = computed(() => taskStore.activeTask);
const logContainer = ref<HTMLElement>();
// 自动滚动到底部
watch(() => task.value?.logs.length, () => {
  nextTick(() => {
    if (logContainer.value) {
      logContainer.value.scrollTop = logContainer.value.scrollHeight;
    }
  });
});
const formatTime = (ts: number) => {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
};
</script>

<style scoped>
.agent-log {
  flex: 1;
  background: #111;
  padding: 12px;
  overflow-y: auto;
  font-family: monospace;
  font-size: 13px;
}
.empty { color: #555; text-align: center; margin-top: 20px; }
.log-line { margin-bottom: 6px; line-height: 1.5; }
.time { color: #666; margin-right: 8px; }
.role { color: #c586c0; margin-right: 6px; font-weight: bold; }
.msg { color: #d4d4d4; }
/* 主脑 action 携带 pluginId 时的调度徽章：独立着色，一眼看出「换了哪个脑子」 */
.plugin-badge {
  display: inline-block; margin-left: 8px; padding: 0 7px;
  font-size: 11px; font-weight: 600; line-height: 18px; border-radius: 10px;
  color: #7cc7ff; background: rgba(86, 182, 194, 0.14); border: 1px solid rgba(86, 182, 194, 0.35);
}
/* 不同类型的日志颜色 */
.log-line.info .msg { color: #9cdcfe; }
.log-line.action .msg { color: #4ec9b0; } /* 动作 - 绿色 */
.log-line.thought .msg { color: #c39bff; font-style: italic; } /* 主脑思考 - 紫色斜体 */
.log-line.error .msg { color: #f48771; } /* 报错 - 红色 */
.log-line.success .msg { color: #b5cea8; font-weight: bold; } /* 成功 - 亮绿 */
</style>
