<template>
  <div class="agent-log" ref="logContainer">
    <div v-if="!rows.length" class="empty">等待任务...</div>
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
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue';
import { useTaskStore } from '../stores/taskStore';
import { useLogStore } from '../stores/log';

// 面板数据源双通道：
//   ① 有主脑任务 → 渲染该任务的独立日志流（原行为不变）
//   ② 无主脑任务 → 渲染全局执行日志（@员工路由 / 岗位回执 / 构建结果）。
//      专业模式中栏是内嵌网页，对话流不可见；这个面板是用户唯一能看到「平台干了什么」的地方。
interface Row {
  type: string;
  timeText: string;
  role?: string;
  message: string;
  pluginId?: string;
}

const taskStore = useTaskStore();
const logStore = useLogStore();
const task = computed(() => taskStore.activeTask);

const formatTime = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

const LEVEL_TO_TYPE: Record<string, string> = {
  info: 'info',
  ok: 'success',
  warn: 'action',
  err: 'error',
};

const rows = computed<Row[]>(() => {
  const t = task.value;
  if (t) {
    return t.logs.map((l) => ({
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
  }));
});

const logContainer = ref<HTMLElement>();
// 自动滚动到底部
watch(() => rows.value.length, () => {
  nextTick(() => {
    if (logContainer.value) {
      logContainer.value.scrollTop = logContainer.value.scrollHeight;
    }
  });
});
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
