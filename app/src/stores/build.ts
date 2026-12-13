// 构建 store：构建状态机 + 日志缓冲 + 事件路由。
//
// P6/P7 重构要点：
// 1) 构建 ID 由前端生成，并在调用 start_build 之前就写入 state，
//    事件到达时即可按 ID 严格过滤，不存在「buildId 为 null 时放行全部事件」的窗口；
// 2) 终态由后端回传的结构化 code 判定（BUILD_CANCELED），不再匹配错误文案；
// 3) start 受理失败时直接落到 failed，避免永远停在 validating。
//
// V6.2.0 高并发 Tab 隔离（Step 1）：
//   - 构建状态改 per-tab：`builds: Record<tabId, BuildState>`，日志/阶段/构建ID 全部按 tab 分桶；
//   - 后端事件只带 buildId（无 tabId），用 `Map<buildId, tabId>` 反向映射精准投递，
//     绝不全局广播（多 Tab 并发构建时 A 的日志不会进 B）；
//   - 单构建互斥改 per-tab（`if (tab.buildId) return`），多 Tab 可各自并发构建；
//   - 组件 API 兼容：`stage/logs/busy/buildId/done/startError` 全部改为读 activeTab 的 getter，
//     单 Tab 调用方零改动（activeTabId 默认 'default'，TabBar 切换时 setActiveTab 同步）。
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
import { useToastStore } from "./toast";
import { onEvoBuildDone } from "./evoIntrospect";
import { useSkillsStore } from "./skills";
import { useAgentStore } from "./agent";
import { useKidmodeStore } from "./kidmode";
import { useDevmodeStore } from "./devmode";
import { useFederationStore } from "./federation";
import { useProblemsStore } from "./problems";
import { MOBILE_INTENT_RE } from "./requirement";
import { decidePipeline } from "../utils/deliverySpec";

/** 当前构建模式（决定产物专属 Logo / 儿童标题 Emoji）：kid=儿童 / dev=开发者 / 其余 pro（默认） */
function currentBuildMode(): "kid" | "pro" | "dev" {
  try {
    if (useDevmodeStore().enabled) return "dev";
    if (useKidmodeStore().enabled) return "kid";
  } catch {
    // store 未就绪时按默认专业版处理
  }
  return "pro";
}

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

/** 单 Tab 的构建状态（按 tabId 分桶；activeTabId 指向当前 Tab） */
export interface BuildState {
  buildId: string | null;
  stage: BuildStage;
  logs: BuildLog[];
  done: BuildDone | null;
  /** start 受理失败的原因（与构建完成后的 done.error 区分） */
  startError: string | null;
  /** 本次构建使用的流水线类型（失败时据此决定是否降级） */
  currentType: string;
  /** 启动参数缓存：降级重跑时复用 */
  lastRoot: string;
  lastOut: string;
  /** 直读本地 HTML 的快速通道路径（为空表示走常规 src/index.html 流程） */
  lastSourceHtml: string;
}

function emptyBuildState(): BuildState {
  return {
    buildId: null,
    stage: "idle",
    logs: [],
    done: null,
    startError: null,
    currentType: "",
    lastRoot: "",
    lastOut: "",
    lastSourceHtml: "",
  };
}

/**
 * V8.0 空目录优雅提示：构建失败且属于「无源码 / 空目录」类错误码时，
 * 前端弹气泡「主脑，当前目录是空的，请先生成代码哦~」，绝不甩红字。
 * Rust 侧错误码：PROJECT_NO_SOURCE（C++ src/main.cpp 不存在 / 未捕获到代码）。
 */
export function isNoSourceBuild(done: BuildDone | null | undefined): boolean {
  if (!done || done.ok) return false;
  if (
    done.code === "PROJECT_NO_SOURCE" ||
    done.code === "BOOTSTRAP_NO_SOURCE" ||
    done.code === "NO_SOURCE_CODE"
  )
    return true;
  // 兜底：按错误文案命中（不同构建器文案略有差异）
  const err = (done.error || "") + " " + (done.code || "");
  return /没有找到任何源码|缺少源码|无源码|main\.cpp 不存在|目录是空的|目录为空|目录下没有找到任何源码文件/i.test(
    err,
  );
}

/** 空目录气泡文案（集中管理，避免各处散落不同说法） */
export const NO_SOURCE_TOAST_TEXT = "主脑，当前目录是空的，请先生成代码哦~";

/** listen() 返回的取消函数；模块级存放，避免放进响应式 state（全局绑定一次，按 buildId 分发） */
let unlisteners: Array<() => void> = [];
/** bind 在途 promise：并发调用共享同一次注册，避免「都看到 length==0 → 各注册一遍」双份监听。 */
let bindInFlight: Promise<void> | null = null;
/** 构建 ID → Tab ID 反向映射（后端事件只带 buildId，精准投递到对应 Tab） */
const tabByBuildId = new Map<string, string>();
/** M3-1 yield：增量拉取轮询定时器句柄（模块级，避免响应式） */
let yieldTimer: number | null = null;
/** M3-1 yield：各构建的已拉取行数 offset（buildId → offset；多 Tab 各自独立） */
const yieldOffsets = new Map<string, number>();
/** 后端已不活跃、但前端仍 busy 的连续探测次数（buildId → 次数）。
 *  done 事件丢失时 busy 会永久卡住 → 编译按钮永久禁用。连续 3 次（约 1.8s）
 *  探测 alive=false 才收敛，避开「刚 start、后端尚未注册」的启动窗口。 */
const deadPollCounts = new Map<string, number>();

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

/** 裁剪日志到 MAX_LOG（per-tab 各自裁剪） */
function trimLogs(tab: BuildState) {
  if (tab.logs.length > MAX_LOG) {
    tab.logs = tab.logs.slice(tab.logs.length - MAX_LOG);
  }
}

export const useBuildStore = defineStore("build", {
  state: () => ({
    /** 当前 Tab（缺省 'default'；TabBar 切换时 setActiveTab 同步为 task.id） */
    activeTabId: "default",
    /** 构建状态分桶：tabId → BuildState（预创建 'default'，保证 getter 永不读空桶） */
    builds: { default: emptyBuildState() } as Record<string, BuildState>,
  }),

  getters: {
    // ---- 兼容组件 API：全部读 activeTab 的构建状态（单 Tab 调用方零改动） ----
    // 注意：getter 不能调用 action（getTab），直接按 activeTabId 读桶；
    // 桶在 state 预创建 'default' + setActiveTab 惰性创建下恒存在。
    busy(): boolean {
      const s = this.builds[this.activeTabId];
      return (
        s.stage !== "idle" &&
        s.stage !== "done" &&
        s.stage !== "failed" &&
        s.stage !== "canceled"
      );
    },
    stage(): BuildStage {
      return this.builds[this.activeTabId].stage;
    },
    logs(): BuildLog[] {
      return this.builds[this.activeTabId].logs;
    },
    buildId(): string | null {
      return this.builds[this.activeTabId].buildId;
    },
    done(): BuildDone | null {
      return this.builds[this.activeTabId].done;
    },
    startError(): string | null {
      return this.builds[this.activeTabId].startError;
    },
    /** 当前 Tab 本次构建使用的流水线类型（agent.ts 读取，用于降级判定） */
    currentType(): string {
      return this.builds[this.activeTabId].currentType;
    },
    /** 当前 Tab 本次构建是否为「直读本地 HTML 快速通道」（用于探针 launcher 判定） */
    lastSourceHtml(): string {
      return this.builds[this.activeTabId].lastSourceHtml;
    },
  },

  actions: {
    /** 取（或惰性创建）指定 Tab 的构建状态；缺省用 activeTabId */
    getTab(tabId?: string): BuildState {
      const id = tabId || this.activeTabId;
      if (!this.builds[id]) this.builds[id] = emptyBuildState();
      return this.builds[id];
    },
    /** 指定 Tab（缺省 activeTab）是否正在构建 */
    isBusy(tabId?: string): boolean {
      const s = this.getTab(tabId);
      return (
        s.stage !== "idle" &&
        s.stage !== "done" &&
        s.stage !== "failed" &&
        s.stage !== "canceled"
      );
    },
    /** 切换当前 Tab（TabBar 调用；单 Tab 时恒指向唯一任务，行为不变） */
    setActiveTab(tabId: string) {
      // 惰性创建目标桶：切到尚无构建历史的 Tab 时，getter 也永不读空
      if (!this.builds[tabId]) this.builds[tabId] = emptyBuildState();
      this.activeTabId = tabId;
    },
    /** 关闭 Tab：清空该 Tab 构建状态 + 反向映射，防内存泄漏 */
    disposeTab(tabId: string) {
      const tab = this.builds[tabId];
      // 该 Tab 构建仍在跑：best-effort 取消后端，避免关闭 Tab 后还继续空转产包
      if (tab?.buildId) {
        void api.cancelBuild(tab.buildId).catch(() => {});
        tabByBuildId.delete(tab.buildId);
      }
      // 清掉该 tab 的所有 buildId 映射（防残留）
      for (const [bid, tid] of tabByBuildId) if (tid === tabId) tabByBuildId.delete(bid);
      for (const bid of yieldOffsets.keys()) if (bid.startsWith(tabId + ":")) yieldOffsets.delete(bid);
      delete this.builds[tabId];
      if (this.activeTabId === tabId) this.activeTabId = "default";
    },

    async start(root: string, outputDir?: string, tabId?: string, sourceHtmlPath?: string) {
      const tid = tabId || this.activeTabId;
      const tab = this.getTab(tid);
      // 空目录绝不能发给 Rust 后端：这里先拦住，给出可读提示（后端另有 PROJECT_NOT_SELECTED 兜底）
      if (!root.trim()) {
        tab.startError = "请先选择项目目录";
        useLogStore().push("SYS", "请先在左侧栏点「＋ 新建项目」，再开始构建", "err");
        return;
      }
      // 兜底：上一次构建已结束、但 buildId 没被清理（done 事件丢失 / 页面重载）时，
      // 不能静默吞掉新的构建请求——否则表现为「代码已经写入 src，却永远不编译」。
      if (tab.buildId && !this.isBusy(tid)) tab.buildId = null;
      if (tab.buildId) return; // 单构建（per-tab）：进行中不允许重复启动

      // 先确定 ID 再调用后端，早于首条事件到达
      tab.buildId = newBuildId();
      tabByBuildId.set(tab.buildId, tid);
      tab.stage = "validating";
      tab.logs = [];
      tab.done = null;
      tab.startError = null;
      tab.lastRoot = root;
      tab.lastOut = outputDir ?? "";
      tab.lastSourceHtml = sourceHtmlPath ?? "";

      try {
        // 直读快速通道：用户给了本地 HTML 绝对路径 → 跳过技能/源码探测，直接套壳打包该文件。
        if (tab.lastSourceHtml) {
          useLogStore().push(
            "BUILD",
            `直读快速通道：跳过代码生成，直接打包本地 HTML → ${tab.lastSourceHtml}`,
            "ok",
          );
          tab.currentType = "web_exe";
          await api.startBuild(
            root,
            "web_exe",
            outputDir,
            tab.buildId,
            currentBuildMode(),
            tab.lastSourceHtml,
          );
          return;
        }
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

        let type: string;
        if (goApk) {
          type = "html_apk";
        } else {
          // 磁盘源码只作为「一致性校正」输入，能不能改判由 DRC 载体契约说了算。
          // 2026-11-26 打地鼠真机：目录里残留上一轮 src/main.cpp（内容是一段
          // "Missing project dependency manifest" 占位报错），旧逻辑 hasCpp 优先
          // 把网页需求洗成 cpp17，最后把占位报错编译成 exe。载体错位必须 fail-closed。
          const disk = { py: false, cpp: false, html: false };
          try {
            const bundle = await api.readProjectSources(root);
            const files = bundle.files.map((f) => f.path);
            disk.py = files.some((p) => /\.py$/i.test(p));
            disk.cpp = files.some((p) => /\.(cpp|cc|cxx|c)$/i.test(p));
            disk.html = files.some((p) => /\.html?$/i.test(p));
          } catch {
            // 读不到源码就只按需求走：后端 start_build 有同样的 fail-closed 兜底
          }
          const current =
            lang === "python" ? "python" : lang === "html" ? "web_exe" : "cpp17";
          const decision = decidePipeline({ reqText, language: lang, current, disk });
          type = decision.type;
          if (decision.reason) useLogStore().push("BUILD", decision.reason, "warn");
        }
        if (type === "python") {
          useLogStore().push("BUILD", "检测到 Python 技能，调用 PyInstaller 打包…");
        }
        if (type === "html_apk") {
          const why = explicitMobile ? "需求明确要求手机端/APK" : "已手动选择移动端技能";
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
        // currentType 必须在 startBuild 之前就位：onBuildDone 用它判「APK 失败→降级 web_exe」，
        // 若放在 await 之后，done 事件在 await 与赋值间的微任务窗口到达时 currentType 还是旧值/空串，
        // 导致 html_apk 快速失败不降级、用户看到裸「失败」而非自动转 web_exe。
        tab.currentType = type;
        await api.startBuild(root, type, outputDir, tab.buildId, currentBuildMode());
      } catch (e) {
        if (tab.buildId) tabByBuildId.delete(tab.buildId);
        tab.buildId = null;
        tab.stage = "failed";
        tab.startError = errMsg(e);
      }
    },
    /** APK 链路失败 → 自动降级为 Windows 桌面 Web 应用（保留已完成日志，另起一个构建） */
    async degradeToWebExe(reason: string, tabId?: string) {
      const tid = tabId || this.activeTabId;
      const tab = this.getTab(tid);
      useLogStore().push(
        "BUILD",
        "安卓 SDK 缺失或打包失败，已自动降级生成 Windows 版桌面应用。",
        "warn",
        reason,
      );
      tab.buildId = newBuildId();
      tabByBuildId.set(tab.buildId, tid);
      tab.currentType = "web_exe";
      tab.stage = "validating";
      tab.done = null;
      try {
        await api.startBuild(
          tab.lastRoot,
          "web_exe",
          tab.lastOut,
          tab.buildId,
          currentBuildMode(),
          tab.lastSourceHtml || undefined,
        );
      } catch (e) {
        if (tab.buildId) tabByBuildId.delete(tab.buildId);
        tab.buildId = null;
        tab.stage = "failed";
        tab.startError = errMsg(e);
      }
    },
    async cancel(tabId?: string) {
      const tab = this.getTab(tabId);
      const id = tab.buildId;
      if (!id) return;
      try {
        await api.cancelBuild(id);
      } catch {
        // 构建可能刚好结束并已从后端表里移除，忽略
      }
    },
    async bind(): Promise<void> {
      if (unlisteners.length > 0) return; // 已绑定：直接返回
      // 并发守卫：两个调用都走到 length==0 检查时，共享同一次注册，
      // 否则 Promise.all 期间第二个调用也会注册一遍（事件重复触发）。
      if (bindInFlight) return bindInFlight;
      bindInFlight = (async () => {
        // 逐个注册并各自兜底：任一个失败只丢该通道的实时展示，绝不整批 reject——
        // reject 会让本次 Promise.all 抛错，已成功的监听句柄被丢弃（泄漏 + 下次重复注册）。
        const set: Array<() => void> = [];
        const tryAdd = async (label: string, factory: () => Promise<() => void>) => {
          try {
            set.push(await factory());
          } catch (e) {
            console.warn(`[build] ${label} 事件监听注册失败：${errMsg(e)}`);
          }
        };
        await tryAdd("log", () =>
          onBuildLog((l: BuildLog) => {
            const tid = tabByBuildId.get(l.buildId);
            if (!tid) return; // 不属于任何已知 Tab（如清理后迟到的帧），丢弃
            const tab = this.getTab(tid);
            tab.logs.push(l);
            trimLogs(tab);
          }),
        );
        await tryAdd("progress", () =>
          onBuildProgress((p: BuildProgress) => {
            const tid = tabByBuildId.get(p.buildId);
            if (!tid) return;
            this.getTab(tid).stage = p.stage as BuildStage;
          }),
        );
        await tryAdd("done", () =>
          onBuildDone((d: BuildDone) => {
            const tid = tabByBuildId.get(d.buildId);
            if (!tid) return;
            const tab = this.getTab(tid);
            // H5 的 APK 链路任何一步失败（SDK 缺失 / 壳模板损坏 / 签名失败）：
            // 不卡死在安卓打包上，直接降级成 Windows 桌面 Web 应用
            if (!d.ok && tab.currentType === "html_apk" && d.code !== "BUILD_CANCELED") {
              void this.degradeToWebExe(d.error ?? d.code ?? "未知错误", tid);
              return;
            }
            tab.done = d;
            tab.stage = settleStage(d);
            tabByBuildId.delete(d.buildId);
            tab.buildId = null;
            yieldOffsets.delete(d.buildId);
            // P0-2 诊断面板：失败 → 解析 stderr 进问题列表；成功/取消/无源码 → 清空本项目问题
            const problems = useProblemsStore();
            if (d.ok || d.code === "BUILD_CANCELED" || isNoSourceBuild(d)) {
              problems.clear(tab.lastRoot);
            } else {
              const stderrText = tab.logs
                .filter((l) => l.stream === "stderr")
                .map((l) => l.line)
                .join("\n");
              problems.setFromText(tab.lastRoot, [d.error, stderrText].filter(Boolean).join("\n"));
            }
            // @Evo 自省：构建成功 → 分析本次交互提炼偏好
            if (d.ok) onEvoBuildDone();
            // 联邦自进化 P1：真失败（非取消/非空目录）采集一条脱敏报告到本地 pending。
            // 只落盘不发网络，失败也不影响构建结果展示。
            if (!d.ok && d.code !== "BUILD_CANCELED" && !isNoSourceBuild(d)) {
              const stderrTail = tab.logs
                .filter((l) => l.stream === "stderr")
                .slice(-6)
                .map((l) => l.line)
                .join("\n");
              const raw = (d.error || stderrTail || `构建失败（${d.code ?? "未知"}）`).trim();
              void useFederationStore().capture({
                stage: "compile",
                errorClass: d.code || "build_failed",
                signature: raw.split("\n")[0] ?? raw,
                detail: raw.slice(0, 2000),
                repro: { mode: currentBuildMode(), target: tab.currentType },
              });
            }
            // V8.0 空目录优雅提示：无源码类失败不甩红字，弹「请先生成代码」气泡
            if (isNoSourceBuild(d)) {
              useToastStore().push(NO_SOURCE_TOAST_TEXT, 5000);
            }
          }),
        );
        // 部分成功也保留（有监听总比没有强）；全失败则留空，下次调用会重试
        unlisteners = set;
        // M3-1 yield：构建期间增量拉取兜底（事件推送可能丢帧，拉取补齐历史）。
        this.startYieldPoll();
      })();
      try {
        await bindInFlight;
      } finally {
        bindInFlight = null;
      }
    },
    /** M3-1 yield：启动增量输出轮询拉取器（幂等，遍历所有活跃构建） */
    startYieldPoll() {
      if (yieldTimer) return;
      const poll = async () => {
        // 遍历所有非空 buildId 的 tab，各自独立增量拉取（多 Tab 并发互不干扰）
        let anyAlive = false;
        for (const tab of Object.values(this.builds)) {
          const id = tab.buildId;
          if (!id) continue;
          anyAlive = true;
          try {
            const slice = await api.getBuildOutput(id, yieldOffsets.get(id) ?? 0);
            if (slice.lines.length > 0) {
              for (const ln of slice.lines) {
                const stream: "stdout" | "stderr" = ln.stream === "stderr" ? "stderr" : "stdout";
                tab.logs.push({ buildId: id, stream, line: ln.line, ts: Date.now() });
              }
              trimLogs(tab);
              yieldOffsets.set(id, slice.nextOffset);
            }
            if (!slice.alive) {
              yieldOffsets.delete(id);
              // done 事件丢失兜底：后端已无此活跃构建，前端却仍停在非终态 →
              // 连续 3 次确认后收敛为 failed，解除「编译按钮永久禁用」。
              if (tab.buildId === id && tab.stage !== "done" && tab.stage !== "failed" && tab.stage !== "canceled") {
                const n = (deadPollCounts.get(id) ?? 0) + 1;
                deadPollCounts.set(id, n);
                if (n >= 3) {
                  tab.stage = "failed";
                  tab.startError = "构建已结束但完成事件丢失，状态已自动复位，请重新编译";
                  tabByBuildId.delete(id);
                  tab.buildId = null;
                  deadPollCounts.delete(id);
                  useLogStore().push("SYS", tab.startError, "warn");
                }
              }
            } else {
              deadPollCounts.delete(id); // 又活跃了：清零，避免误判
            }
          } catch {
            // 构建可能已结束、后端 store 已清理：删该构建 offset
            yieldOffsets.delete(id);
          }
        }
        if (!anyAlive) {
          this.stopYieldPoll();
        }
      };
      yieldTimer = window.setInterval(poll, 600);
    },
    /** M3-1 yield：停止轮询并重置（全部构建结束后调用） */
    stopYieldPoll() {
      if (yieldTimer) {
        window.clearInterval(yieldTimer);
        yieldTimer = null;
      }
      yieldOffsets.clear();
    },
    unbind() {
      unlisteners.forEach((f) => f());
      unlisteners = [];
      // 同步释放：若上次 bind 在途，unbind 后 bindInFlight 不应再挡住下一次 bind
      bindInFlight = null;
    },
  },
});
