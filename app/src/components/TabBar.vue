<template>
  <div class="tab-bar">
    <div
      v-for="task in taskStore.taskList"
      :key="task.id"
      :class="['tab-item', { active: task.id === taskStore.activeTaskId }]"
      @click="taskStore.switchTask(task.id)"
    >
      <span class="status-dot" :class="task.status"></span>
      {{ task.name }}
    </div>
    <!-- 新建任务按钮 -->
    <button class="new-tab-btn" @click="handleNewTask"> + </button>
  </div>
</template>

<script setup lang="ts">
import { useTaskStore } from '../stores/taskStore';
const taskStore = useTaskStore();
const handleNewTask = () => {
  const name = prompt('请输入任务名称 (例如: 贪吃蛇大屏):');
  if (name) taskStore.createTask(name);
};
</script>

<style scoped>
.tab-bar {
  display: flex;
  background: #1e1e24;
  padding: 4px 8px;
  gap: 4px;
  border-bottom: 1px solid #333;
}
.tab-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  background: #2a2a35;
  border-radius: 6px 6px 0 0;
  cursor: pointer;
  font-size: 13px;
  color: #aaa;
}
.tab-item.active {
  background: #333342;
  color: #fff;
  border-top: 2px solid #007acc;
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #555;
}
.status-dot.thinking { background: #f1c40f; }
.status-dot.compiling { background: #3498db; }
.status-dot.success { background: #2ecc71; }
.status-dot.error { background: #e74c3c; }
.new-tab-btn {
  background: transparent;
  border: none;
  color: #aaa;
  font-size: 18px;
  cursor: pointer;
  padding: 0 10px;
}
.new-tab-btn:hover { color: #fff; }
</style>
