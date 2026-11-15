// 中栏「动态智能分屏」开关：代码预览 / 日志 / 构建产物由左侧工具栏控制显隐。
// 只存纯 UI 偏好（localStorage 持久化），不承载业务数据。
import { defineStore } from "pinia";

const LS_CODE = "webtoexe.layout.showCode";
const LS_LOG = "webtoexe.layout.showLog";
const LS_ARTIFACTS = "webtoexe.layout.showArtifacts";
// 心流模式（Vibe Mode）：小白模式——隐藏右侧代码/日志，只留大对话框 + 运行入口
const LS_VIBE = "webtoexe.layout.vibe";
// 新手引导是否已完成（"1"=已登录完成，与 OnboardingOverlay 旧 key 保持一致）
const LS_ONBOARD_DONE = "webtoexe.has_logged_in";
// v2：默认高度改为「窗口高 30%」（专业模式 70/30 布局），升 key 让旧值（240px）失效一次
const LS_BRAIN_H = "webtoexe.layout.brainPanelHeight.v2";

/** 主脑面板高度上下限（拖动条用；上限再由窗口高度在组件里二次裁剪） */
export const BRAIN_MIN_H = 120;
export const BRAIN_MAX_H = 720;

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
      /** 是否显示执行日志（默认开，占下半区一半高度） */
      showLog: blankRight ? true : logOn,
      /** 是否显示构建产物（默认关，开启后与代码预览上下分屏） */
      showArtifacts: readBool(LS_ARTIFACTS, false),
      /**
       * 主脑面板展开模式（默认不展开）：
       * 0=思考轨迹+任务文本框都隐藏；1=只展开思考轨迹；2=只展开任务文本框；3=同时展开。
       * 由中栏控制坞的「展开」按钮循环切换（不持久化：每次启动都回到默认收起）。
       */
      brainPanelMode: 0 as number,
      /** 主脑面板高度（px）：鼠标按住面板上边缘上下拖动调整，持久化记忆；默认窗口高 30% */
      brainPanelHeight: readNum(LS_BRAIN_H, defaultBrainHeight(), BRAIN_MIN_H, BRAIN_MAX_H),
      /**
       * 指令控制台（底部终端输入条）是否展开。
       * 默认折叠 = 底部整条让给网页，只在控制坞末端留一个圆形终端图标；点击才弹出气泡。
       * 不持久化：每次启动回到折叠态（折叠态才是「省屏幕」的默认形态）。
       */
      consoleOpen: false,
      /**
       * 心流模式（Vibe Mode）：小白体验「只提需求 → 后台生成 → 丢 EXE」。
       * 开启后隐藏右侧代码预览与执行日志，只留大对话框 + 控制坞「编译成功·运行」胶囊。
       * 持久化（用户偏好），与 showCode/showLog 互不干扰——退出心流即恢复原分屏。
       */
      vibe: readBool(LS_VIBE, false),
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
    };
  },
  actions: {
    toggleCode() {
      this.showCode = !this.showCode;
    },
    toggleLog() {
      this.showLog = !this.showLog;
    },
    toggleArtifacts() {
      this.showArtifacts = !this.showArtifacts;
    },
    /** 主脑面板展开 4 态循环：都隐藏 → 思考轨迹 → 任务文本框 → 同时 → 都隐藏 */
    cycleBrainPanel() {
      this.brainPanelMode = (this.brainPanelMode + 1) % 4;
    },
    /** 控制台气泡开合（圆形终端图标点击 / 自动休眠收回都走这里） */
    setConsoleOpen(open: boolean) {
      this.consoleOpen = open;
    },
    toggleConsole() {
      this.consoleOpen = !this.consoleOpen;
    },
    /** 心流模式开关：只改标志位，右栏收起/恢复由 MainLayout 的 v-show 响应 */
    toggleVibe() {
      this.vibe = !this.vibe;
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
  },
});

/** 分屏开关持久化：组件里任意方式修改状态都会被 $subscribe 捕获并落盘 */
export function watchLayoutPersist() {
  const store = useLayoutStore();
  store.$subscribe((_mutation, state) => {
    localStorage.setItem(LS_CODE, state.showCode ? "1" : "0");
    localStorage.setItem(LS_LOG, state.showLog ? "1" : "0");
    localStorage.setItem(LS_ARTIFACTS, state.showArtifacts ? "1" : "0");
    localStorage.setItem(LS_BRAIN_H, String(state.brainPanelHeight));
    localStorage.setItem(LS_VIBE, state.vibe ? "1" : "0");
  });
}
