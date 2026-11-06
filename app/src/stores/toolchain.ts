// 工具链 store：状态渲染 + 安装事件路由。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useLogStore } from "./log";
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

/** 人类可读的下载进度文案：[BUILD] 正在下载 MinGW 工具链: 30.5 MB / 86.0 MB (35%) */
function downloadText(done: number, total: number, percent: number): string {
  const mb = (n: number) => (n / 1048576).toFixed(1);
  const size = total > 0 ? `${mb(done)} MB / ${mb(total)} MB` : `${mb(done)} MB`;
  return `正在下载 MinGW 工具链: ${size} (${percent}%)`;
}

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
          // 说明行（测速/AI 寻址）不带 percent，别把它覆盖成 undefined 让进度条归零
          if (typeof p.percent === "number") this.info.percent = p.percent;
          this.info.message = p.message;
          // 左侧日志实时显示下载量（Rust 侧已按 500ms / 1MB 节流，这里原地更新同一行）
          const log = useLogStore();
          if (p.stage === "downloading") {
            // 有字节数 = 正常进度；没有字节数 = 测速 / 切换镜像 / AI 寻址等说明行
            const text =
              p.downloadedBytes != null
                ? downloadText(p.downloadedBytes, p.totalBytes ?? 0, p.percent ?? 0)
                : p.message || "正在准备下载…";
            log.progress("BUILD", text);
          }
        }),
        onToolchainDone((p: ToolchainDone) => {
          if (p.id !== ID) return;
          this.installing = false;
          this.info.state = (p.state as TcState) ?? (p.ok ? "ready" : "error");
          if (p.error) this.info.error = p.error;
          useLogStore().endProgress();
          void this.refresh();
        }),
      ]);
    },
  },
});
