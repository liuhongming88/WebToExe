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
import { useAgentStore } from "./agent";
import { MOBILE_INTENT_RE } from "./requirement";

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

/** M3-1 yield：增量拉取轮询定时器句柄 + 已拉取行数 offset（模块级，避免响应式） */
let yieldTimer: number | null = null;
let yieldOffset = 0;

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
    /** 本次构建使用的流水线类型（失败时据此决定是否降级） */
    currentType: "",
    /** 启动参数缓存：降级重跑时复用 */
    lastRoot: "",
    lastOut: "",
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
        useLogStore().push("SYS", "请先在左侧栏点「＋ 新建项目」，再开始构建", "err");
        return;
      }
      // 兜底：上一次构建已结束、但 buildId 没被清理（done 事件丢失 / 页面重载）时，
      // 不能静默吞掉新的构建请求——否则表现为「代码已经写入 src，却永远不编译」。
      if (this.buildId && !this.busy) this.buildId = null;
      if (this.buildId) return; // 单构建：进行中不允许重复启动

      // 先确定 ID 再调用后端，早于首条事件到达
      this.buildId = newBuildId();
      this.stage = "validating";
      this.logs = [];
      this.done = null;
      this.startError = null;
      this.lastRoot = root;
      this.lastOut = outputDir ?? "";

      try {
        // 按当前技能的语言选择流水线：python → PyInstaller，其余 → g++
        // H5 分两类：只有「H5 移动端网页(mobile_web)」出安卓 APK；
        // 大数据大屏 / 看板这类桌面 H5 技能直接走 web_exe 生成 Windows exe。
        const skills = useSkillsStore();
        const lang = skills.language;
        // 网页监工 Agent + 产物通道规则：APK 通道仅在【用户手动选了移动端技能】或
        // 【需求文本明确要求 手机/安卓/APK】时才走；其余 Agent 自动判定一律 web_exe，
        // 绝不因「技能被自动识别为 mobile_web」或「大屏/看板意图」而静默降级成安卓 APK。
        const agent = useAgentStore();
        const reqText = String(agent.originalRequirement || "");
        const explicitMobile = MOBILE_INTENT_RE.test(reqText);
        const manualMobile = skills.mode === "manual" && skills.current === "mobile_web";
        const goApk =
          lang === "html" && skills.current === "mobile_web" && (explicitMobile || manualMobile);
        let type: string =
          lang === "python" ? "python" : lang === "html" ? (goApk ? "html_apk" : "web_exe") : "cpp17";
        // 物理绝缘：以 src/ 里真实存在的源码为准。技能状态可能残留，曾出现
        // 「Python 代码被当成 C++」→ 下载 MinGW、调 g++ 打包必然失败。
        try {
          const bundle = await api.readProjectSources(root);
          const files = bundle.files.map((f) => f.path);
          const hasPy = files.some((p) => /\.py$/i.test(p));
          const hasCpp = files.some((p) => /\.(cpp|cc|cxx|c)$/i.test(p));
          const decided = hasPy && !hasCpp ? "python" : hasCpp && !hasPy ? "cpp17" : type;
          if (decided !== type) {
            useLogStore().push(
              "BUILD",
              `技能状态与磁盘源码不一致，已按 src/ 实际文件改为「${decided}」流水线`,
              "warn",
            );
            type = decided;
          }
        } catch {
          // 读不到源码就按技能走：后端 start_build 有同样规则的兜底
        }
        // 网页监工 Agent：HTML 且未满足 APK 通道条件 → 明确锁定 web_exe，绝不落 APK。
        // 覆盖「技能被自动识别为 mobile_web 但用户没手动选、需求也没说要手机端」的场景。
        if (lang === "html" && !goApk) {
          type = "web_exe";
          useLogStore().push(
            "BUILD",
            "网页监工 Agent：非「手动选移动端技能 / 明确要求手机 APK」需求，已锁定 Windows 桌面 Web 应用（web_exe），禁止安卓 APK 通道。",
            "warn",
          );
        }
        if (type === "python") {
          useLogStore().push("BUILD", "检测到 Python 技能，调用 PyInstaller 打包…");
        }
        if (type === "html_apk") {
          // 只有【手动选移动端技能】或【明确要求手机/APK】才会走到这里（goApk=true）
          const why = explicitMobile ? "需求明确要求手机端/APK" : "已手动选择移动端技能";
          // 没有可用的安卓打包环境时不报错，直接降级为 Windows 桌面 Web 应用
          const ready = await api.apkReady();
          if (ready) {
            useLogStore().push("BUILD", `检测到移动端意图（${why}），使用安卓 WebView 壳打包 APK…`);
          } else {
            type = "web_exe";
            useLogStore().push(
              "BUILD",
              "未检测到安卓打包环境，已自动降级生成 Windows 端 Web 桌面应用。",
              "warn",
            );
          }
        }
        if (type === "web_exe") {
          useLogStore().push("BUILD", "检测到桌面 H5 技能，使用 web_exe 套壳生成 Windows exe…");
        }
        await api.startBuild(root, type, outputDir, this.buildId);
        this.currentType = type;
      } catch (e) {
        this.buildId = null;
        this.stage = "failed";
        this.startError = errMsg(e);
      }
    },
    /** APK 链路失败 → 自动降级为 Windows 桌面 Web 应用（保留已完成日志，另起一个构建） */
    async degradeToWebExe(reason: string) {
      useLogStore().push(
        "BUILD",
        "安卓 SDK 缺失或打包失败，已自动降级生成 Windows 版桌面应用。",
        "warn",
        reason,
      );
      this.buildId = newBuildId();
      this.currentType = "web_exe";
      this.stage = "validating";
      this.done = null;
      try {
        await api.startBuild(this.lastRoot, "web_exe", this.lastOut, this.buildId);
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
          // H5 的 APK 链路任何一步失败（SDK 缺失 / 壳模板损坏 / 签名失败）：
          // 不卡死在安卓打包上，直接降级成 Windows 桌面 Web 应用
          if (!d.ok && this.currentType === "html_apk" && d.code !== "BUILD_CANCELED") {
            void this.degradeToWebExe(d.error ?? d.code ?? "未知错误");
            return;
          }
          this.done = d;
          this.stage = settleStage(d);
          this.buildId = null;
          this.stopYieldPoll();
        }),
      ]);
      // M3-1 yield：构建期间增量拉取兜底（事件推送可能丢帧，拉取补齐历史）。
      // 构建开始（buildId 非空）即轮询 getBuildOutput，append 到 logs；
      // 构建结束（buildId 置 null / alive=false）即停。
      this.startYieldPoll();
    },
    /** M3-1 yield：启动增量输出轮询拉取器（幂等） */
    startYieldPoll() {
      if (yieldTimer) return;
      const poll = async () => {
        const id = this.buildId;
        if (!id) return;
        try {
          const slice = await api.getBuildOutput(id, yieldOffset);
          if (slice.lines.length > 0) {
            // 增量行转成 BuildLog 追加（与事件推送同构，前端日志面板统一消费）
            for (const ln of slice.lines) {
              const stream: "stdout" | "stderr" = ln.stream === "stderr" ? "stderr" : "stdout";
              this.logs.push({ buildId: id, stream, line: ln.line, ts: Date.now() });
            }
            if (this.logs.length > MAX_LOG) {
              this.logs = this.logs.slice(this.logs.length - MAX_LOG);
            }
            yieldOffset = slice.nextOffset;
          }
          if (!slice.alive) {
            this.stopYieldPoll();
          }
        } catch {
          // 构建可能已结束、后端 store 已清理：停止轮询
          this.stopYieldPoll();
        }
      };
      yieldTimer = window.setInterval(poll, 600);
    },
    /** M3-1 yield：停止轮询并重置 offset */
    stopYieldPoll() {
      if (yieldTimer) {
        window.clearInterval(yieldTimer);
        yieldTimer = null;
      }
      yieldOffset = 0;
    },
    unbind() {
      unlisteners.forEach((f) => f());
      unlisteners = [];
    },
  },
});
