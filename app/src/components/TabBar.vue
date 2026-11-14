<template>
  <!-- 无标签页且非开发者模式时整行隐藏：不再留一条只挂着 ⋮ 的空行 -->
  <div v-if="taskStore.taskList.length || dev.enabled" class="tab-bar">
    <div
      v-for="task in taskStore.taskList"
      :key="task.id"
      :class="['tab-item', { active: task.id === taskStore.activeTaskId }]"
      @click="taskStore.switchTask(task.id)"
    >
      <span class="status-dot" :class="task.status"></span>
      <span class="tab-name">{{ task.name }}</span>
      <button
        class="tab-close"
        title="关闭任务"
        @click.stop="handleCloseTask(task)"
      >
        ×
      </button>
    </div>
    <!-- 多端协同 · 手机遥控入口：推到右端，手机扫码远程指挥电脑 -->
    <button class="remote-btn" title="多端协同 · 手机遥控（扫码远程指挥电脑）" @click="showRemote = true">
      📱 手机遥控
    </button>

    <MobileRemotePanel v-if="showRemote" @close="showRemote = false" />
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useTaskStore } from "../stores/taskStore";
import { useBuildStore } from "../stores/build";
import { useDevmodeStore } from "../stores/devmode";
import type { TaskContext } from "../stores/taskStore";
import MobileRemotePanel from "./common/MobileRemotePanel.vue";

const taskStore = useTaskStore();
const buildStore = useBuildStore();
const dev = useDevmodeStore();
/** 多端协同弹窗开关（手机遥控入口） */
const showRemote = ref(false);

// 关键同步：taskStore.activeTaskId 一变化，buildStore.activeTabId 必须跟随。
// 否则切换 Tab 后 build 的 getters/start() 仍指向旧 Tab 的构建状态 → 日志串线（污染）。
// immediate: 首次挂载（含单 Tab 场景）也强制对齐，杜绝 buildStore 滞留 'default' 造成误路由。
watch(
  () => taskStore.activeTaskId,
  (id) => {
    if (id) buildStore.setActiveTab(id);
  },
  { immediate: true },
);

// Step 3 内存回收：关闭 Tab = 清 taskStore 数据 + 释放主脑互斥锁（运行中则先取消）
// + 清 buildStore 该 Tab 的构建状态/反向映射。两者必须成对调用，防状态串线与泄漏。
const handleCloseTask = (task: TaskContext) => {
  const running =
    task.status === "thinking" || task.status === "coding" || task.status === "compiling";
  if (running && !confirm(`任务「${task.name}」正在运行，关闭将中止该任务。确认关闭？`)) {
    return;
  }
  taskStore.disposeTab(task.id);
  buildStore.disposeTab(task.id);
};

</script>

<style scoped>
.tab-bar {
  display: flex;
  align-items: center;
  background: #1e1e24;
  padding: 4px 8px;
  gap: 4px;
  border-bottom: 1px solid #333;
}
/* 多端协同 · 手机遥控入口：右端青色胶囊 */
.remote-btn {
  margin-left: auto;
  flex-shrink: 0; font-size: 11.5px; line-height: 1; padding: 6px 11px;
  border: 1px solid rgba(35, 213, 213, 0.55); border-radius: 999px;
  color: #23d5d5; background: rgba(35, 213, 213, 0.08);
  white-space: nowrap; user-select: none; cursor: pointer;
  transition: background 0.2s ease, box-shadow 0.2s ease;
}
.remote-btn:hover {
  background: rgba(35, 213, 213, 0.18);
  box-shadow: 0 0 10px rgba(35, 213, 213, 0.35);
}
.tab-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  background: #2a2a35;
  border-radius: 6px 6px 0 0;
  cursor: pointer;
  font-size: 13px;
  color: #aaa;
  user-select: none;
}
.tab-item.active {
  background: #333342;
  color: #fff;
  border-top: 2px solid #007acc;
}
.tab-name {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #555;
  flex-shrink: 0;
}
.status-dot.thinking { background: #f1c40f; }
.status-dot.compiling { background: #3498db; }
.status-dot.success { background: #2ecc71; }
.status-dot.error { background: #e74c3c; }
.tab-close {
  background: transparent;
  border: none;
  color: #777;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
  border-radius: 3px;
  flex-shrink: 0;
}
.tab-close:hover {
  background: #e74c3c;
  color: #fff;
}
</style>
