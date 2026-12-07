// 3D 助手 · 统一情绪/状态源（单一事实来源）
//
// 聊天面板左栏、语音台居中、右下角悬浮球三处 AssistantFace 共用本 store 的 phase，
// 不再各自内联一套映射表。情绪优先级（高 → 低）：
//   ① 正在聆听（ASR）→ thinking（聆听）
//   ② 主脑终局：failed=error / success=success
//   ③ 主脑过程：compiling/testing/cooldown=working，waiting=thinking
//   ④ 总控兜底：aborted=error，done=success，analyzing/deploying/generating/repairing=working
//   ⑤ 主脑任务骨架（taskStore）：coding/compiling=working，thinking=thinking，error/success 对齐
//   ⑥ TTS 正在播报 → thinking（应答）
//   ⑦ 其余 idle
//
// 语音内核 `voice` 的 listening/speaking 是普通 getter（非响应式），这里用 250ms 轮询
// 镜像进 state，供 computed 消费；轮询在 MainLayout onMounted 启动、onBeforeUnmount 停止。
import { defineStore } from "pinia";
import { voice } from "../utils/voiceKernel";
import { useAgentStore } from "./agent";
import { useOrchestratorStore } from "./orchestrator";
import { useTaskStore } from "./taskStore";
import type { AssistantPhase } from "../components/assistantFace/faces";

/** 情绪元数据：徽章文案 + 悬浮球 emoji + 配色（供 UI 直接取用） */
export interface AssistantEmotion {
  phase: AssistantPhase;
  /** 徽章/悬浮球标题文案 */
  label: string;
  /** 悬浮球收起态图标 */
  emoji: string;
  /** 状态色（CSS 色值，供点/描边使用） */
  tint: string;
}

const AGENT_MAP: Record<string, AssistantPhase> = {
  idle: "idle",
  waiting: "thinking",
  compiling: "working",
  testing: "working",
  cooldown: "working",
  success: "success",
  failed: "error",
  paused: "idle",
};

const ORCH_MAP: Record<string, AssistantPhase> = {
  idle: "idle",
  analyzing: "working",
  deploying: "working",
  generating: "working",
  repairing: "working",
  done: "success",
  aborted: "error",
};

const TASK_MAP: Record<string, AssistantPhase> = {
  idle: "idle",
  thinking: "thinking",
  coding: "working",
  compiling: "working",
  error: "error",
  success: "success",
};

const EMOTION: Record<AssistantPhase, Omit<AssistantEmotion, "phase">> = {
  idle: { label: "待机", emoji: "🤖", tint: "#6fd3ff" },
  thinking: { label: "思考中", emoji: "🤔", tint: "#7ea8ff" },
  working: { label: "执行中", emoji: "⚙️", tint: "#ffab4a" },
  error: { label: "异常", emoji: "😣", tint: "#ff6b6b" },
  success: { label: "完成", emoji: "🎉", tint: "#4ade80" },
};

export const useAssistantPhaseStore = defineStore("assistantPhase", {
  state: () => ({
    /** 语音内核是否正在收音（轮询镜像，非响应式 getter 的兜底） */
    listening: false,
    /** 语音内核是否正在播报（TTS） */
    speaking: false,
    timer: null as ReturnType<typeof setInterval> | null,
  }),

  getters: {
    /** 五态相位：三处 3D 渲染层共用 */
    phase(state): AssistantPhase {
      // ① 聆听优先：用户正在说话，助手一定是「在听」的姿态
      if (state.listening) return "thinking";

      const agent = useAgentStore();
      const fromAgent = AGENT_MAP[agent.phase];
      if (fromAgent === "error" || fromAgent === "success") return fromAgent;

      const orch = useOrchestratorStore();
      const fromOrch = ORCH_MAP[orch.phase];
      if (fromOrch === "error" || fromOrch === "success") return fromOrch;

      const task = useTaskStore().activeTask;
      const fromTask = task ? TASK_MAP[task.status] : undefined;

      // ②③ 主脑过程态优先于总控兜底
      if (fromAgent === "working" || fromAgent === "thinking") return fromAgent;
      if (fromTask === "working" || fromTask === "thinking") return fromTask;
      if (fromOrch === "working") return fromOrch;

      // ⑥ TTS 应答中：助手在说话，回到思考/应答姿态
      if (state.speaking) return "thinking";

      return "idle";
    },

    /** 情绪元数据：聆听/播报在 thinking 相位上再细分文案与图标 */
    emotion(state): AssistantEmotion {
      const base = EMOTION[this.phase];
      if (state.listening) {
        return { phase: "thinking", label: "聆听中", emoji: "🎤", tint: "#7ea8ff" };
      }
      if (state.speaking) {
        return { phase: "thinking", label: "应答播报", emoji: "🔊", tint: "#7ea8ff" };
      }
      return { phase: this.phase, ...base };
    },
  },

  actions: {
    /** 启动语音状态轮询（MainLayout 挂载时调用，幂等） */
    startPolling() {
      if (this.timer) return;
      const sync = () => {
        this.listening = voice.listening;
        this.speaking = voice.speaking;
      };
      sync();
      this.timer = setInterval(sync, 250);
    },

    /** 停止轮询（卸载时调用，避免后台空转） */
    stopPolling() {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    },
  },
});
