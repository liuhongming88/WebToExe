import { defineStore } from "pinia";
import { api } from "../api/invoke";
import type { OpenMotionStatus } from "../api/types";

export type VideoPluginStatus = Pick<OpenMotionStatus, "configured" | "valid" | "kitRegistered">;

/** 只有用户显式指定/接入 OpenMotion，且源码与技能包都真实就位，视频工作台才启用。 */
export function isVideoPluginEnabled(status: VideoPluginStatus | null): boolean {
  return !!(status?.configured && status.valid && status.kitRegistered);
}

export const useVideoPluginStore = defineStore("videoPlugin", {
  state: () => ({
    status: null as VideoPluginStatus | null,
    loaded: false,
  }),
  getters: {
    enabled: (state) => isVideoPluginEnabled(state.status),
  },
  actions: {
    apply(status: VideoPluginStatus | null) {
      this.status = status;
      this.loaded = true;
    },
    async refresh(): Promise<boolean> {
      try {
        this.apply(await api.openmotionStatus());
      } catch {
        // 浏览器预览或 IPC 尚未就绪时保持关闭，不能把探测失败当成插件可用。
        this.apply(null);
      }
      return this.enabled;
    },
  },
});
