<template>
  <!-- 没有任何标签页就整行隐藏（高度 0）：只剩开发者模式标记时，这里会变成一条
       10px 高的 #1e1e24 空灰带，压在标题栏下面很扎眼。 -->
  <div v-if="taskStore.taskList.length" class="tab-bar">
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
    <!-- 手机遥控入口已统一收到窗口标题栏（TitleBar 的 📱，位于最小化按钮左边），
         此处不再放第二行胶囊按钮。 -->
  </div>
</template>

<script setup lang="ts">
import { watch } from "vue";
import { useTaskStore } from "../stores/taskStore";
import { useBuildStore } from "../stores/build";
import type { TaskContext } from "../stores/taskStore";

const taskStore = useTaskStore();
const buildStore = useBuildStore();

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
/* Compiler Shell：任务标签栏是一条 30px 的终端页签带，扁平、无圆角、靠 1px 硬线分隔 */
.tab-bar {
  display: flex;
  align-items: stretch;
  height: 30px;
  background: var(--surface-0);
  padding: 0 8px;
  gap: 0;
  border-bottom: 1px solid var(--line);
  font-family: var(--font-mono);
}
/* 多端协同 · 手机遥控入口已上移到窗口标题栏（TitleBar 的 📱），此处保留样式坑位说明：
   不要再往 TabBar 加第二行入口按钮，否则顶栏会变成两行。 */
.tab-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 12px;
  background: transparent;
  border-right: 1px solid var(--line);
  border-radius: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--t3);
  user-select: none;
  transition: color var(--dur), background var(--dur);
}
.tab-item:first-child { border-left: 1px solid var(--line); }
.tab-item:hover { background: var(--ink-1); color: var(--t1); }
.tab-item.active {
  background: var(--surface-1);
  color: var(--t1);
}
/* 选中态：底部 1px 暖橙游标，不做整块高亮 */
.tab-item.active::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 1px;
  background: var(--accent);
}
.tab-name {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--t3);
  flex-shrink: 0;
}
.status-dot.thinking { background: var(--c-gold); }
.status-dot.compiling { background: var(--accent); }
.status-dot.success { background: var(--c-ok); }
.status-dot.error { background: var(--c-alert); }
.tab-close {
  background: transparent;
  border: none;
  color: var(--t3);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  padding: 0 3px;
  border-radius: 2px;
  flex-shrink: 0;
}
.tab-close:hover {
  background: rgba(255, 107, 107, 0.16);
  color: var(--c-alert);
}
</style>
