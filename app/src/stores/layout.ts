// 中栏「动态智能分屏」开关：代码预览 / 日志 / 构建产物由左侧工具栏控制显隐。
// 只存纯 UI 偏好（localStorage 持久化），不承载业务数据。
import { defineStore } from "pinia";

const LS_CODE = "webtoexe.layout.showCode";
const LS_LOG = "webtoexe.layout.showLog";
// 右栏代码区视图：code=代码编辑器 / preview=网页实时预览（记住上次选择）
const LS_CODE_VIEW = "webtoexe.layout.codeView";
// P0-1 项目文件树：右栏代码区左侧的文件树 / Diff 审阅侧栏（默认关闭，避免挤占 Monaco）
const LS_FILES = "webtoexe.layout.showFiles";
// P0 内嵌系统终端：中栏底部真实 shell 面板（与 AI 开发者终端不同）
const LS_TERMINAL = "webtoexe.layout.showTerminal";
// 系统终端高度：可拖拽 + 持久化（旧版写死 240px，用户抱怨「只有那么小的窗口」）
const LS_TERMINAL_H = "webtoexe.layout.terminalHeight";
// v2：产物列表面板改为默认可显隐（左栏唯一的常驻板块），升 key 让旧的隐式 "0" 失效一次
const LS_ARTIFACTS = "webtoexe.layout.showArtifacts.v2";
// 新手引导是否已完成（"1"=已登录完成，与 OnboardingOverlay 旧 key 保持一致）
const LS_ONBOARD_DONE = "webtoexe.has_logged_in";
// v2：默认高度改为「窗口高 30%」（专业模式 70/30 布局），升 key 让旧值（240px）失效一次
const LS_BRAIN_H = "webtoexe.layout.brainPanelHeight.v2";

/** 主脑面板高度上下限（拖动条用；上限再由窗口高度在组件里二次裁剪） */
export const BRAIN_MIN_H = 120;
export const BRAIN_MAX_H = 720;
/** 系统终端高度上下限（拖动条用；上限再由组件在拖动时按中栏实际高度二次裁剪） */
export const TERMINAL_MIN_H = 120;
export const TERMINAL_MAX_H = 900;

/**
 * 系统终端默认高度：窗口高度的 42%。
 * 旧版写死 240px，在 1080p 屏上只剩十来行，读编译日志基本没法用。
 */
function defaultTerminalHeight(): number {
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  return Math.min(TERMINAL_MAX_H, Math.max(260, Math.round(vh * 0.42)));
}

function readBool(key: string, fallback: boolean): boolean {
  const v = localStorage.getItem(key);
  return v === null ? fallback : v === "1";
}

function readNum(key: string, fallback: number, min: number, max: number): number {
  const v = Number(localStorage.getItem(key));
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/**
 * 主脑面板默认高度：窗口高度的 30%。
 * 专业模式布局目标 = 上方网页约 70% + 下方指令台 + 轨迹/日志约 30%。
 */
function defaultBrainHeight(): number {
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return Math.min(BRAIN_MAX_H, Math.max(240, Math.round(vh * 0.3)));
}

export const useLayoutStore = defineStore("layout", {
  state: () => {
    const codeOn = readBool(LS_CODE, true);
    const logOn = readBool(LS_LOG, true);
    // 两个面板都被关掉时右栏只剩一片空白（异常持久化状态），回落默认全开，避免「右侧栏消失」
    const blankRight = !codeOn && !logOn;
    return {
      /** 是否显示代码预览（默认开） */
      showCode: blankRight ? true : codeOn,
      /**
       * 右栏视图：code=代码编辑器（默认）/ preview=网页实时预览。
       * 网页预览直接跑项目里的 HTML，改完即看，不必先编译成 exe。
       */
      codeView: (localStorage.getItem(LS_CODE_VIEW) === "preview" ? "preview" : "code") as
        | "code"
        | "preview",
      /** 是否显示执行日志（默认开，占下半区一半高度） */
      showLog: blankRight ? true : logOn,
      /** 是否显示右栏「项目文件」侧栏（文件树 + Diff 审阅；默认关） */
      showFiles: readBool(LS_FILES, false),
      /** 是否显示中栏底部的项目系统终端（默认关） */
      showTerminal: readBool(LS_TERMINAL, false),
      /** 系统终端面板高度（px）：上边缘拖动条调整，持久化；默认窗口高 42% */
      terminalHeight: readNum(LS_TERMINAL_H, defaultTerminalHeight(), TERMINAL_MIN_H, TERMINAL_MAX_H),
      /** 是否显示构建产物（左栏产物列表；默认开，可折叠/隐藏） */
      showArtifacts: readBool(LS_ARTIFACTS, true),
      /**
       * 主脑面板展开模式（默认不展开）：
       * 0=思考轨迹+任务文本框都隐藏；1=只展开思考轨迹；2=只展开任务文本框；3=同时展开。
       * 由控制坞「更多 → 任务日志与轨迹」手动开关（不持久化：每次启动都回到默认收起）。
       */
      brainPanelMode: 0 as number,
      /** 主脑面板高度（px）：鼠标按住面板上边缘上下拖动调整，持久化记忆；默认窗口高 30% */
      brainPanelHeight: readNum(LS_BRAIN_H, defaultBrainHeight(), BRAIN_MIN_H, BRAIN_MAX_H),
      /**
       * 指令控制台（底部终端输入条）是否展开。
       * 默认折叠 = 底部整条让给网页；入口收进控制坞「更多 → 打开指令控制台」，点击才弹气泡。
       * 不持久化：每次启动回到折叠态（折叠态才是「省屏幕」的默认形态）。
       */
      consoleOpen: false,
      /**
       * 新手引导遮罩是否可见（V8.0 全局状态管理）：
       * 不再由 OnboardingOverlay 组件本地 ref 自行判定——进入开发者模式（DevTerminal）时
       * 必须能强制关闭，否则引导卡片与终端同时渲染会造成界面状态重叠错乱。
       * 初始值 = 尚未完成登录（localStorage 无 "1"）。
       */
      onboardVisible: (() => {
        try {
          return localStorage.getItem(LS_ONBOARD_DONE) !== "1";
        } catch {
          return false;
        }
      })(),
      /**
       * 「一键领取免费额度 → Token 福利页」跨路由请求：
       * 设置页（/settings）里 ApiManualConfig 点按钮 → 置位 + 跳回工作台；
       * MainLayout 挂载后消费该标志 → 打开扩展中心并直达【Token 福利】Tab。
       * 用标志而非直接调用，因为 ExtensionHub 是 MainLayout 内组件，设置页访问不到。
       */
      pendingOpenTokenWelfare: false,
      /**
       * 「💡 提示词」跨组件请求：控制坞 / 其他组件点按钮 → 置位；
       * MainLayout 侧消费后打开扩展中心并直达【提示词】Tab。
       * 与 Token 福利同一套机制：组件树深处拿不到 ExtensionHub 实例。
       */
      pendingOpenPrompts: false,
      /**
       * 托盘右键「算力巡航 / 圆桌日志」跨路由请求：
       * 托盘回调在 Rust 侧发事件，主进程（main.ts）负责路由回工作台并置位；
       * MainLayout 挂载或标志变化时消费 → showExtension + focusTab。
       * null = 无请求；字符串 = 目标 Tab（"cruise" / "roundtable"）。
       */
      pendingHubTab: null as string | null,
      /**
       * 「我的站点」跨组件请求：扩展中心「工具调度台」点卡片 → 置位；
       * FloatingDock（控制坞 🌐 站点管理）常驻挂载，消费后直接展开 SiteManager。
       * 组件树里拿不到控制坞的本地 ref，只能用一次性标志转达。
       */
      pendingOpenSiteManager: false,
    };
  },
  actions: {
    toggleCode() {
      this.showCode = !this.showCode;
    },
    /** 切换右栏视图（代码 / 网页预览）；切到预览时确保右栏可见 */
    setCodeView(view: "code" | "preview") {
      this.codeView = view;
      if (view === "preview") this.showCode = true;
    },
    /** 代码 ↔ 预览 互切（左栏按钮 / 代码栏按钮共用） */
    toggleCodeView() {
      this.setCodeView(this.codeView === "preview" ? "code" : "preview");
    },
    toggleLog() {
      this.showLog = !this.showLog;
    },
    /** 项目文件侧栏：打开时同时确保代码区可见（否则侧栏挂在隐藏的右栏里看不见） */
    toggleFiles() {
      this.showFiles = !this.showFiles;
      if (this.showFiles) this.showCode = true;
    },
    toggleTerminal() {
      this.showTerminal = !this.showTerminal;
    },
    /** 设置系统终端高度（拖动时连续调用，内部做上下限裁剪） */
    setTerminalHeight(h: number) {
      this.terminalHeight = Math.min(TERMINAL_MAX_H, Math.max(TERMINAL_MIN_H, Math.round(h)));
    },
    /** 双击拖动条：恢复默认高度（窗口高 42%） */
    resetTerminalHeight() {
      this.terminalHeight = defaultTerminalHeight();
    },
    /** 恢复默认布局：显隐回首启缺省（代码/日志/产物开，文件树/终端关），两个高度回窗口默认 */
    resetLayout() {
      this.showCode = true;
      this.showLog = true;
      this.showFiles = false;
      this.showTerminal = false;
      this.showArtifacts = true;
      this.codeView = "code";
      this.terminalHeight = defaultTerminalHeight();
      this.brainPanelHeight = defaultBrainHeight();
    },
    toggleArtifacts() {
      this.showArtifacts = !this.showArtifacts;
    },
    /** 默认收起形态的显隐开关：0（隐藏）↔ 3（日志 + 轨迹同屏） */
    toggleBrainPanelVisible() {
      this.brainPanelMode = this.brainPanelMode === 0 ? 3 : 0;
    },
    /**
     * 有平台对话就自动展开主脑面板（0 → 3：思考轨迹 + 任务日志同屏）。
     * 专业模式默认折叠，用户下指令 / 员工回执 / 主脑动作发生时必须能被看见，
     * 否则「我指了人，界面毫无反应」= 白干。已在展开态（1/2/3）时不改动用户的显隐选择。
     */
    autoRevealBrainPanel() {
      if (this.brainPanelMode === 0) this.brainPanelMode = 3;
    },
    /** 控制台气泡开合（圆形终端图标点击 / 自动休眠收回都走这里） */
    setConsoleOpen(open: boolean) {
      this.consoleOpen = open;
    },
    toggleConsole() {
      this.consoleOpen = !this.consoleOpen;
    },
    /** 设置主脑面板高度（拖动时连续调用，内部做上下限裁剪） */
    setBrainPanelHeight(h: number) {
      this.brainPanelHeight = Math.min(BRAIN_MAX_H, Math.max(BRAIN_MIN_H, Math.round(h)));
    },
    /** 引导完成：全局关闭遮罩并持久化（与旧 localStorage key 兼容，老用户不重复弹） */
    markOnboardDone() {
      this.onboardVisible = false;
      try {
        localStorage.setItem(LS_ONBOARD_DONE, "1");
      } catch {
        /* 持久化失败仅影响下次启动，不影响本次 */
      }
    },
    /** 强制关闭引导遮罩（进入开发者模式 / 重置工作区时调用；不写 localStorage，不视为已完成） */
    forceHideOnboard() {
      this.onboardVisible = false;
    },
    /** 设置页「一键领取免费额度」：置位跨路由标志（消费方是 MainLayout） */
    requestOpenTokenWelfare() {
      this.pendingOpenTokenWelfare = true;
    },
    /** MainLayout 挂载后消费：返回是否应打开 Token 福利页，并清除标志（一次性） */
    consumeOpenTokenWelfare(): boolean {
      const v = this.pendingOpenTokenWelfare;
      this.pendingOpenTokenWelfare = false;
      return v;
    },
    /** 💡 提示词：置位跨组件标志（消费方是 MainLayout） */
    requestOpenPrompts() {
      this.pendingOpenPrompts = true;
    },
    /** MainLayout 消费：返回是否应直达【提示词】Tab，并清除标志（一次性） */
    consumeOpenPrompts(): boolean {
      const v = this.pendingOpenPrompts;
      this.pendingOpenPrompts = false;
      return v;
    },
    /** 托盘右键请求打开扩展中心某个 Tab（"cruise" / "roundtable"） */
    requestOpenHubTab(tab: string) {
      this.pendingHubTab = tab;
    },
    /** MainLayout 消费：返回待打开的 Tab，并清除标志（一次性） */
    consumeOpenHubTab(): string | null {
      const v = this.pendingHubTab;
      this.pendingHubTab = null;
      return v;
    },
    /** 扩展中心「工具调度台 → 我的站点」：置位跨组件标志（消费方是 FloatingDock） */
    requestOpenSiteManager() {
      this.pendingOpenSiteManager = true;
    },
    /** FloatingDock 消费：返回是否应展开站点管理，并清除标志（一次性） */
    consumeOpenSiteManager(): boolean {
      const v = this.pendingOpenSiteManager;
      this.pendingOpenSiteManager = false;
      return v;
    },
  },
});

/** 分屏开关持久化：组件里任意方式修改状态都会被 $subscribe 捕获并落盘 */
export function watchLayoutPersist() {
  const store = useLayoutStore();
  store.$subscribe((_mutation, state) => {
    localStorage.setItem(LS_CODE, state.showCode ? "1" : "0");
    localStorage.setItem(LS_LOG, state.showLog ? "1" : "0");
    localStorage.setItem(LS_FILES, state.showFiles ? "1" : "0");
    localStorage.setItem(LS_TERMINAL, state.showTerminal ? "1" : "0");
    localStorage.setItem(LS_ARTIFACTS, state.showArtifacts ? "1" : "0");
    localStorage.setItem(LS_CODE_VIEW, state.codeView);
    localStorage.setItem(LS_BRAIN_H, String(state.brainPanelHeight));
    localStorage.setItem(LS_TERMINAL_H, String(state.terminalHeight));
  });
}
