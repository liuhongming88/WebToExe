// 构建 store：构建状态机 + 日志缓冲 + 事件路由。
//
// P6/P7 重构要点：
// 1) 构建 ID 由前端生成，并在调用 start_build 之前就写入 state，
//    事件到达时即可按 ID 严格过滤，不存在「buildId 为 null 时放行全部事件」的窗口；
// 2) 终态由后端回传的结构化 code 判定（BUILD_CANCELED），不再匹配错误文案；
// 3) start 受理失败时直接落到 failed，避免永远停在 validating。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import {
  onBuildDone,
  onBuildLog,
  onBuildProgress,
  type BuildDone,
  type BuildLog,
  type BuildProgress,
} from "../api/events";
import { useLogStore } from "./log";
import { useSkillsStore } from "./skills";

export type BuildStage =
  | "idle"
  | "validating"
  | "checking_toolchain"
  | "installing_toolchain"
  | "compiling"
  | "collecting"
  | "done"
  | "failed"
  | "canceled";

const MAX_LOG = 300;

/** listen() 返回的取消函数；模块级存放，避免放进响应式 state */
let unlisteners: Array<() => void> = [];

/** 终态判定：ok=false 时只有 code 能区分「取消」与「失败」 */
function settleStage(d: BuildDone): BuildStage {
  if (d.code === "BUILD_CANCELED") return "canceled";
  return d.ok ? "done" : "failed";
}

/** WebView2 安全上下文提供 randomUUID；极旧运行时回退到时间戳+随机串 */
function newBuildId(): string {
  const c = crypto as Crypto & { randomUUID?: () => string };
  return c.randomUUID?.() ?? `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export const useBuildStore = defineStore("build", {
  state: () => ({
    buildId: null as string | null,
    stage: "idle" as BuildStage,
    logs: [] as BuildLog[],
    done: null as BuildDone | null,
    /** start 受理失败的原因（与构建完成后的 done.error 区分） */
    startError: null as string | null,
  }),
  getters: {
    busy: (s): boolean =>
      s.stage !== "idle" &&
      s.stage !== "done" &&
      s.stage !== "failed" &&
      s.stage !== "canceled",
  },
  actions: {
    async start(root: string, outputDir?: string) {
      // 空目录绝不能发给 Rust 后端：这里先拦住，给出可读提示（后端另有 PROJECT_NOT_SELECTED 兜底）
      if (!root.trim()) {
        this.startError = "请先选择项目目录";
        useLogStore().push("SYS", "请先在顶栏点「选择目录」，再开始构建", "err");
        return;
      }
      if (this.buildId) return; // 单构建：进行中不允许重复启动

      // 先确定 ID 再调用后端，早于首条事件到达
      this.buildId = newBuildId();
      this.stage = "validating";
      this.logs = [];
      this.done = null;
      this.startError = null;

      try {
        // 按当前技能的语言选择流水线：python.md → PyInstaller，mobile_web → APK 套壳，其余 → g++
        const lang = useSkillsStore().language;
        const type = lang === "python" ? "python" : lang === "html" ? "html_apk" : "cpp17";
        if (type === "python") {
          useLogStore().push("BUILD", "检测到 Python 技能，调用 PyInstaller 打包…");
        }
        if (type === "html_apk") {
          useLogStore().push("BUILD", "检测到 H5 移动端技能，使用安卓 WebView 壳打包 APK…");
        }
        await api.startBuild(root, type, outputDir, this.buildId);
      } catch (e) {
        this.buildId = null;
        this.stage = "failed";
        this.startError = errMsg(e);
      }
    },
    async cancel() {
      const id = this.buildId;
      if (!id) return;
      try {
        await api.cancelBuild(id);
      } catch {
        // 构建可能刚好结束并已从后端表里移除，忽略
      }
    },
    async bind(): Promise<void> {
      if (unlisteners.length > 0) return; // 幂等：重复调用直接返回
      unlisteners = await Promise.all([
        onBuildLog((l: BuildLog) => {
          if (l.buildId !== this.buildId) return;
          this.logs.push(l);
          if (this.logs.length > MAX_LOG) {
            this.logs = this.logs.slice(this.logs.length - MAX_LOG);
          }
        }),
        onBuildProgress((p: BuildProgress) => {
          if (p.buildId !== this.buildId) return;
          this.stage = p.stage as BuildStage;
        }),
        onBuildDone((d: BuildDone) => {
          if (d.buildId !== this.buildId) return;
          this.done = d;
          this.stage = settleStage(d);
          this.buildId = null;
        }),
      ]);
    },
    unbind() {
      unlisteners.forEach((f) => f());
      unlisteners = [];
    },
  },
});
