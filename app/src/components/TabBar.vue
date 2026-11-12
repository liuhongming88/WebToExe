<template>
  <div class="tab-bar">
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
    <!-- 新建任务按钮 -->
    <button class="new-tab-btn" @click="handleNewTask"> + </button>
    <!-- V6.3 上下文污染防御：显眼的「清空会话」按钮（清掉中间网页历史对话 + 复位当前任务态） -->
    <button class="clear-chat-btn" title="清空当前会话（重置中间网页对话，避免历史代码污染新需求）" @click="handleClearConversation">
      🧹 清空会话
    </button>
  </div>
</template>

<script setup lang="ts">
import { watch } from 'vue';
import { useTaskStore } from '../stores/taskStore';
import { useBuildStore } from '../stores/build';
import { useAgentStore } from '../stores/agent';
import { api } from '../api/invoke';
import type { TaskContext } from '../stores/taskStore';

const taskStore = useTaskStore();
const buildStore = useBuildStore();
const agentStore = useAgentStore();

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

const handleNewTask = () => {
  const name = prompt('请输入任务名称 (例如: 贪吃蛇大屏):');
  if (name) taskStore.createTask(name);
};

// V6.3 上下文污染防御：显眼清空会话按钮。
// 清掉中间网页的历史对话（贪吃蛇等旧记忆）+ 复位当前任务状态，让下一条需求从零开始。
const handleClearConversation = () => {
  const task = taskStore.activeTask;
  if (!task) return;
  const running =
    task.status === 'thinking' || task.status === 'coding' || task.status === 'compiling';
  if (running) {
    // 正在跑主脑：先请求后端取消（best-effort）+ 释放互斥锁 + 停看门狗，再原地复位
    void api.orchestratorCancel(task.id).catch(() => {});
    agentStore.releaseMain(task.id);
    taskStore.stopWatchdog();
  }
  // 让中间网页开新对话（桥接未就绪时静默降级，不阻断）
  void agentStore.ensureFreshChat().catch(() => {});
  // 复位当前任务态：清空日志/代码/状态，输入框解锁
  task.logs = [];
  task.currentCode = '';
  task.status = 'idle';
  task.outputPath = undefined;
  task.fileUpdatedAt = undefined;
  task.fileUpdatedPath = undefined;
  // 同步清掉预览区的旧代码，避免残留"贪吃蛇"误导新任务
  void import('../stores/preview').then(({ usePreviewStore }) => {
    usePreviewStore().set('', '');
  });
};

// Step 3 内存回收：关闭 Tab = 清 taskStore 数据 + 释放主脑互斥锁（运行中则先取消）
// + 清 buildStore 该 Tab 的构建状态/反向映射。两者必须成对调用，防状态串线与泄漏。
const handleCloseTask = (task: TaskContext) => {
  const running =
    task.status === 'thinking' || task.status === 'coding' || task.status === 'compiling';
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
  background: #1e1e24;
  padding: 4px 8px;
  gap: 4px;
  border-bottom: 1px solid #333;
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
.new-tab-btn {
  background: transparent;
  border: none;
  color: #aaa;
  font-size: 18px;
  cursor: pointer;
  padding: 0 10px;
}
.new-tab-btn:hover { color: #fff; }
.clear-chat-btn {
  margin-left: 8px;
  background: transparent;
  border: 1px solid #7f5a1e;
  color: #e8b64c;
  font-size: 12px;
  cursor: pointer;
  padding: 4px 10px;
  border-radius: 4px;
  white-space: nowrap;
}
.clear-chat-btn:hover {
  background: #7f5a1e;
  color: #fff;
}
</style>
