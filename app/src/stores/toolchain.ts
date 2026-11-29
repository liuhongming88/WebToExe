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

/** 环境体检单项（get_env_health / fix_all_env 返回） */
export interface EnvHealthItem {
  id: string;
  displayName: string;
  state: "missing" | "ready" | "error";
  version?: string;
  installPath?: string;
  error?: string;
}

/** 环境体检面板的展示元数据 */
export const ENV_ITEMS: Record<
  string,
  { icon: string; hint: string; needs: string }
> = {
  node: { icon: "🟩", hint: "模型 Provider / 网关 / 网页插件运行所需", needs: "一键获取大模型" },
  python: { icon: "🐍", hint: "Python 项目编译（PyInstaller）所需", needs: "编译 Python" },
  git: { icon: "🔀", hint: "GitHub 技能吞噬（V8.0）与 CLI 工具所需", needs: "GitHub 技能搜索" },
  "mingw64-cpp17": { icon: "🛠️", hint: "C++ 项目编译（g++ / gcc）所需", needs: "编译 C++" },
};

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
    // 环境体检（Node / Python / Git / MinGW 四件套）
    envHealth: [] as EnvHealthItem[],
    fixing: false,
    // 工具链下载源（首选 + 备用镜像），前端展示可点击下载链接
    downloads: null as {
      id: string;
      displayName: string;
      version: string;
      sizeBytes: number;
      urls: { label: string; url: string }[];
    } | null,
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
    /** 拉取工具链下载源列表（展示下载链接用，无下载副作用） */
    async loadDownloads() {
      try {
        this.downloads = await api.getToolchainDownloads(ID);
      } catch {
        this.downloads = null;
      }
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
    /** 刷新环境体检（只读，无下载副作用） */
    async refreshEnv() {
      const items = await api.getEnvHealth();
      if (Array.isArray(items)) this.envHealth = items;
    },
    /** 一键修复：静默补齐所有缺失运行时，返回修复后清单 */
    async fixAllEnv() {
      this.fixing = true;
      try {
        const items = await api.fixAllEnv();
        if (Array.isArray(items)) this.envHealth = items;
      } finally {
        this.fixing = false;
      }
      await this.refresh();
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
