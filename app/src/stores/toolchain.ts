// 工具链 store：状态渲染 + 安装事件路由。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import {
  onToolchainDone,
  onToolchainProgress,
  type ToolchainDone,
  type ToolchainProgress,
} from "../api/events";

export type TcState =
  | "unknown"
  | "checking"
  | "missing"
  | "installing"
  | "ready"
  | "error";

interface TcInfo {
  state: TcState;
  version?: string;
  installPath?: string;
  error?: string;
  stage?: string;
  percent?: number;
  message?: string;
}

const ID = "mingw64-cpp17";

export const useToolchainStore = defineStore("toolchain", {
  state: () => ({
    id: ID,
    info: { state: "unknown" } as TcInfo,
    installing: false,
    uninstalling: false,
    bound: false,
  }),
  actions: {
    async refresh() {
      this.info = await api.getToolchainStatus(ID);
      this.installing = this.info.state === "installing";
    },
    async install() {
      this.installing = true;
      const r = await api.installToolchain(ID);
      if (!r.accepted) {
        this.installing = false;
      }
      await this.refresh();
    },
    async cancel() {
      await api.cancelToolchainInstall(ID);
    },
    async uninstall() {
      this.uninstalling = true;
      try {
        await api.uninstallToolchain(ID);
        await this.refresh();
      } finally {
        this.uninstalling = false;
      }
    },
    async bind(): Promise<void> {
      // 应用级只注册一次监听（App.vue 调用），重复调用直接忽略，避免监听器累积
      if (this.bound) return;
      this.bound = true;
      await Promise.all([
        onToolchainProgress((p: ToolchainProgress) => {
          if (p.id !== ID) return;
          this.info.state = "installing";
          this.info.stage = p.stage;
          this.info.percent = p.percent;
          this.info.message = p.message;
        }),
        onToolchainDone((p: ToolchainDone) => {
          if (p.id !== ID) return;
          this.installing = false;
          this.info.state = (p.state as TcState) ?? (p.ok ? "ready" : "error");
          if (p.error) this.info.error = p.error;
          void this.refresh();
        }),
      ]);
    },
  },
});
