<template>
  <div class="agent-log" ref="logContainer" @scroll.passive="onScroll">
    <div v-if="plan.length" class="plan-panel">
      <div class="plan-title">📋 任务清单</div>
      <div v-for="(s, i) in plan" :key="i" :class="['plan-step', s.status]">
        <span class="plan-mark">{{ planMark(s.status) }}</span>
        <span class="plan-text">{{ s.title }}</span>
      </div>
    </div>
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
// 主脑 update_plan 维护的任务清单（orchestrator://plan_todo 驱动），日志流顶部渲染
const plan = computed(() => task.value?.plan ?? []);
const planMark = (status: string) => (status === 'done' ? '✅' : status === 'in_progress' ? '▶️' : '○');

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
/**
 * 贴底才自动滚：用户上滚看历史时不再被新日志拽走（旧版无脑滚到底，看一半就被抢回去）。
 * 距离底部 ≤ 24px 视为贴底。
 */
const stick = ref(true);
function onScroll() {
  const el = logContainer.value;
  if (!el) return;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}
let raf = 0;
watch(
  () => rows.value.length,
  () => {
    if (!stick.value) return;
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
  background: #111;
  padding: 12px;
  overflow-y: auto;
  font-family: monospace;
  font-size: 13px;
  /* 滚动条常显，不靠鼠标划入才出现 */
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: #3a3a3a #111;
}
.agent-log::-webkit-scrollbar { width: 10px; }
.agent-log::-webkit-scrollbar-track { background: #111; }
.agent-log::-webkit-scrollbar-thumb { background: #3a3a3a; border-radius: 6px; border: 2px solid #111; }
.agent-log::-webkit-scrollbar-thumb:hover { background: #4d4d4d; }
.empty { color: #555; text-align: center; margin-top: 20px; }
/* 任务清单面板（update_plan）：日志流顶部，主脑自维护的 todo */
.plan-panel {
  margin-bottom: 12px; padding: 10px 12px;
  background: rgba(86, 182, 194, 0.06);
  border: 1px solid rgba(86, 182, 194, 0.25);
  border-radius: 8px;
}
.plan-title { color: #9cdcfe; font-weight: 600; margin-bottom: 8px; font-size: 13px; }
.plan-step { display: flex; align-items: baseline; gap: 8px; margin-bottom: 5px; line-height: 1.5; }
.plan-step:last-child { margin-bottom: 0; }
.plan-mark { flex: none; font-size: 12px; }
.plan-text { color: #d4d4d4; font-size: 13px; }
.plan-step.in_progress .plan-text { color: #4ec9b0; font-weight: 600; }
.plan-step.done .plan-text { color: #6a9955; text-decoration: line-through; opacity: 0.75; }
.plan-step.pending .plan-text { color: #808080; }
.log-line { margin-bottom: 6px; line-height: 1.5; }
.time { color: #666; margin-right: 8px; }
.role { color: #c586c0; margin-right: 6px; font-weight: bold; }
.msg { color: #d4d4d4; }
/* 主脑 action 携带 pluginId 时的调度徽章：独立着色，一眼看出「换了哪个脑子」 */
.plugin-badge {
  display: inline-block; margin-left: 8px; padding: 0 7px;
  font-size: var(--fs-12); font-weight: 600; line-height: 18px; border-radius: 10px;
  color: var(--accent); background: rgba(86, 182, 194, 0.14); border: 1px solid rgba(86, 182, 194, 0.35);
}
/* 不同类型的日志颜色 */
.log-line.info .msg { color: #9cdcfe; }
.log-line.action .msg { color: #4ec9b0; } /* 动作 - 绿色 */
.log-line.thought .msg { color: #c39bff; font-style: italic; } /* 主脑思考 - 紫色斜体 */
.log-line.error .msg { color: #f48771; } /* 报错 - 红色 */
.log-line.success .msg { color: #b5cea8; font-weight: bold; } /* 成功 - 亮绿 */
</style>
