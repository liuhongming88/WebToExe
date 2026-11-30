import { defineStore } from "pinia";
import { voice } from "../utils/voiceKernel";

/**
 * 语音偏好（UI 响应式镜像）。
 *
 * 真正的「能听能说」能力与偏好持久化都在 `utils/voiceKernel.ts` 的单例 `voice` 里，
 * 本 store 只是给设置面板提供一个响应式的开关视图（pinia 自动解包 ref），
 * 避免把 Vue 响应式耦合进内核。状态变更经 `setTtsReply` 回写内核/localStorage。
 */
export const useVoiceStore = defineStore("voice", {
  state: () => ({
    /** 「回复自动语音播报」开关（默认开，用户拍板「回复要说话」） */
    ttsReplyOn: voice.ttsReply,
  }),
  actions: {
    toggleTtsReply() {
      this.ttsReplyOn = !this.ttsReplyOn;
      voice.setTtsReply(this.ttsReplyOn);
    },
  },
});
