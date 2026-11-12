// V6.0 主脑架构 · 多任务状态容器（Task Store）
//
// 与 agentStore（项目经理 / 执行引擎，仍保留）分工：
//   taskStore → 多任务并行骨架：每个任务一个 Tab，独立日志流 / 状态 / 代码
//   agentStore → 现有执行引擎（需求分析、编译、修复闭环）不动
//
// 事件通道（与后端 orchestrator.rs 严格对齐）：
//   orchestrator://log          后端主脑日志流（含 JSON 动作 write_file / compile）
//   orchestrator://code_updated 代码落盘 / 打补丁后推送
//   orchestrator://done         完成 / 报错
import { defineStore } from 'pinia';
import { listen } from '@tauri-apps/api/event';
import { api, errMsg } from '../api/invoke';
import { usePreviewStore } from './preview';
import { useToastStore } from './toast';
import { useArtifactsStore } from './artifacts';
import { useAgentStore } from './agent';

export interface TaskLog {
  type: 'info' | 'action' | 'thought' | 'error' | 'success';
  role?: string; // 如：架构师、专家
  message: string;
  timestamp: number;
  /** 主脑 action 携带的插件 id（如 provider-trae），AgentLog 渲染为小徽章 */
  pluginId?: string;
}

export interface TaskContext {
  id: string;
  name: string;
  status: 'idle' | 'thinking' | 'coding' | 'compiling' | 'error' | 'success';
  logs: TaskLog[];
  currentCode: string;
  outputPath?: string;
  /** 最近一次代码更新（write_file / apply_patch 落盘后），驱动右侧「文件已更新」绿点 */
  fileUpdatedAt?: number;
  fileUpdatedPath?: string;
  /** 本任务绑定的项目根（全英文路径），orchestrator://done 后用于刷新产物列表 */
  projectRoot: string;
}

export const useTaskStore = defineStore('task', {
  state: () => ({
    tasks: {} as Record<string, TaskContext>,
    activeTaskId: '',
    isBound: false,
    /** 最近一次主脑任务完成时间戳（orchestrator://done 成功时刷新）。
     *  产物面板 watch 它重新拉取 dist/ 产物——主脑流程不发 build://done，
     *  ArtifactsPanel 只 watch build.stage 会漏刷新，此信号补上。 */
    lastArtifactDoneAt: 0,
  }),

  getters: {
    activeTask(state): TaskContext | null {
      return state.tasks[state.activeTaskId] || null;
    },
    taskList(state): TaskContext[] {
      return Object.values(state.tasks);
    },
  },

  actions: {
    // 1. 创建新任务（新开 Tab）
    createTask(name: string, projectRoot = '') {
      const id = crypto.randomUUID();
      this.tasks[id] = {
        id,
        name,
        status: 'idle',
        logs: [],
        currentCode: '',
        projectRoot,
      };
      this.activeTaskId = id;
      return id;
    },

    // 2. 切换 Tab
    switchTask(id: string) {
      this.activeTaskId = id;
    },

    // 2.5 关闭 Tab（Step 3 内存回收）：清理该任务数据 + 释放互斥锁 + 若在跑先取消主脑。
    // 调用方（TabBar.vue）需同步调用 buildStore.disposeTab(taskId) 清构建状态。
    disposeTab(taskId: string) {
      const task = this.tasks[taskId];
      if (!task) return;

      // 该 Tab 正在跑主脑：先请求后端取消（best-effort），再立刻释放互斥锁。
      // 锁必须立刻释放——否则关闭一个运行中 Tab 会让所有 Tab 永久死锁。
      // 取消后的 orchestrator://done 会再次 releaseMain(taskId)：此时锁已被他人持有 → no-op，安全。
      const running =
        task.status === 'thinking' || task.status === 'coding' || task.status === 'compiling';
      const agent = useAgentStore();
      if (running && agent.mainTabId === taskId) {
        void api.orchestratorCancel(taskId).catch(() => {});
      }
      agent.releaseMain(taskId);

      delete this.tasks[taskId];

      // 若关闭的是当前 Tab：切到剩余第一个；没有剩余则自动新建默认任务（保证恒有 1 个 Tab）
      if (this.activeTaskId === taskId) {
        const remaining = Object.keys(this.tasks);
        if (remaining.length > 0) {
          this.activeTaskId = remaining[0];
        } else {
          this.createTask('任务 1');
        }
      }
    },

    // 3. 启动主脑循环（调用后端 orchestrator_start）
    async startOrchestrator(prompt: string, projectRoot: string) {
      if (!this.activeTaskId) return;
      const task = this.tasks[this.activeTaskId];

      // V6.2.0 主脑互斥锁（agentStore 单例的过渡保护，见 agent.ts TODO(V6.3.0)）：
      // 同一时间只允许一个 Tab 跑主脑调度。若其他 Tab 正在跑，弹提示并拒绝启动。
      const agent = useAgentStore();
      if (!agent.tryAcquireMain(task.id)) {
        useToastStore().push('当前有其他任务正在运行，请等待完成或先中止该任务', 4000);
        return;
      }

      task.logs = [];
      task.status = 'thinking';
      // 绑定项目根（全英文）：orchestrator://done 后用它刷新产物列表
      task.projectRoot = projectRoot;
      this.pushLog('info', `用户需求：${prompt}`);

      if (!this.isBound) {
        this.bindBackendEvents();
        this.isBound = true;
      }

      try {
        await api.orchestratorStart(task.id, prompt, projectRoot);
      } catch (e) {
        task.status = 'error';
        // errMsg 提取后端 AppError 的 message（直接 `${e}` 会显示 [object Object]）
        this.pushLog('error', `启动失败: ${errMsg(e)}`);
        // 启动失败不会有 orchestrator://done → 立刻释放互斥锁，避免锁死其他 Tab
        agent.releaseMain(task.id);
      }
    },

    // 4. 接收后端的流式推流
    bindBackendEvents() {
      // 监听日志（包含主脑的 JSON 动作）
      listen('orchestrator://log', (event: any) => {
        const { taskId, role, action, message, pluginId } = event.payload;
        const task = this.tasks[taskId];
        if (!task) return; // 忽略不属于当前任务的事件

        // 根据主脑的动作，更新状态；action 携带 pluginId 时随日志带上，UI 渲染为调度徽章
        if (action === 'write_file') {
          task.status = 'coding';
          task.logs.push({ type: 'action', role, pluginId, message: `正在生成文件...`, timestamp: Date.now() });
        } else if (action === 'compile') {
          task.status = 'compiling';
          task.logs.push({ type: 'action', role, pluginId, message: `正在调用编译器...`, timestamp: Date.now() });
        } else if (action === 'llm_call') {
          // 模型/插件调用：主脑换脑子（换插件）时最直观的展示点
          task.status = 'thinking';
          task.logs.push({ type: 'action', role, pluginId, message: message || `正在调用模型...`, timestamp: Date.now() });
        } else if (action === 'thought') {
          // 主脑思考过程可视化：独立样式打印 [主脑思考] ${thought}
          task.logs.push({
            type: 'thought',
            role: '主脑',
            message: `[主脑思考] ${message || ''}`,
            timestamp: Date.now(),
          });
        } else if (action === 'log') {
          // 主脑动作详情行（如 `[主脑动作] 写入 src/main.cpp -> [编译] 成功`），原样展示
          if (message) {
            task.logs.push({ type: 'action', role, pluginId, message, timestamp: Date.now() });
          }
        }
      });

      // 监听代码更新（write_file / apply_patch 落盘后）：Monaco 实时刷新 + 右侧「文件已更新」绿点
      listen('orchestrator://code_updated', (event: any) => {
        const { taskId, content, path } = event.payload;
        const task = this.tasks[taskId];
        if (!task) return;
        task.currentCode = content;
        task.fileUpdatedAt = Date.now();
        task.fileUpdatedPath = path || '';
        // 同步进主代码编辑器（Monaco）：CodePreview 300ms 防抖后 setValue 实时刷新
        usePreviewStore().set(content, path ? `主脑 · ${path}` : '主脑更新');
        // 右侧「文件已更新」绿点：CodePreview watch preview.fileUpdatedAt 显示 3 秒
        usePreviewStore().markFileUpdated(path || '');
      });

      // 监听完成或报错
      listen('orchestrator://done', (event: any) => {
        const { taskId, success, outputPath, error } = event.payload;
        const task = this.tasks[taskId];
        if (!task) return;
        // 主脑结束（成功或失败）→ 释放互斥锁，允许其他 Tab 启动主脑
        useAgentStore().releaseMain(taskId);

        if (success) {
          // 主脑触发 finish：界面状态重置为 idle（Tab 圆点回灰），并弹出「任务完成」通知
          task.status = 'idle';
          task.outputPath = outputPath;
          // 主脑完成 → 通知产物面板重新拉取（主脑流程不发 build://done，见 lastArtifactDoneAt）
          this.lastArtifactDoneAt = Date.now();
          this.pushLog('success', `✅ 主脑任务完成，产物已生成！`, taskId);
          useToastStore().push('✅ 任务完成', 4000);
          // 用任务绑定的项目根直接刷新产物并压入 Pinia（正确根，非切换后可能变化的 project.root；
          // artifactsStore.refresh 有幂等防护，与 lastArtifactDoneAt 通知不双刷）
          if (task.projectRoot) {
            void useArtifactsStore().refresh(task.projectRoot);
          }
        } else {
          task.status = 'error';
          this.pushLog('error', `❌ 运行失败：${error}`, taskId);
        }
      });
    },

    pushLog(type: TaskLog['type'], message: string, targetTaskId?: string) {
      const id = targetTaskId || this.activeTaskId;
      if (this.tasks[id]) {
        this.tasks[id].logs.push({ type, message, timestamp: Date.now() });
      }
    },
  },
});
