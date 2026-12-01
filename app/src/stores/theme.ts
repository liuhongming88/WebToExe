// 深浅色主题：切换根元素上的 data-theme，由 App.vue 的 CSS 变量生效。
// 选择保存在 localStorage，重启后自动恢复。
import { defineStore } from "pinia";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useKidmodeStore } from "./kidmode";
import { useDevmodeStore } from "./devmode";

export type ThemeMode = "dark" | "light";

const STORAGE_KEY = "webtoexe.theme";
/** 界面字号缩放（D7：年纪大 / 字小看不清的用户要求字体可调）
 *  上限锁到 125%：140% 会把固定布局整体顶出视口（右侧/底部被裁，看着像界面崩），已废弃该档。
 *  下限锁到 105%：100% 档等于「布局完全不放」，设置页高度取满 `100vh` 后最容易把
 *  头部按钮顶出可视区（用户实测「调到最小反而整个界面爆了、点不了关不掉」），故不再提供。 */
const SCALE_KEY = "webtoexe.uiScale";
export const SCALE_MIN = 1.05;
export const SCALE_MAX = 1.25;
/** 标准档：旧版存过 140% / 100% 的用户一律回落到这里或下限 */
export const SCALE_DEFAULT = 1.1;

function readStoredScale(): number {
  try {
    const raw = Number(localStorage.getItem(SCALE_KEY));
    if (!Number.isFinite(raw) || raw <= 0) return SCALE_DEFAULT;
    // 旧版「特大 140%」及任何超过上限的值：回落到标准 110%，并把存储值一起修正
    if (raw > SCALE_MAX) {
      try { localStorage.setItem(SCALE_KEY, String(SCALE_DEFAULT)); } catch { /* 忽略 */ }
      return SCALE_DEFAULT;
    }
    // 低于下限（含历史 100% 档）：一次性抬到 105% 并回写 —— 界面自愈，无需用户手动改回
    if (raw < SCALE_MIN) {
      try { localStorage.setItem(SCALE_KEY, String(SCALE_MIN)); } catch { /* 忽略 */ }
      return SCALE_MIN;
    }
    return Math.min(SCALE_MAX, raw);
  } catch {
    return SCALE_DEFAULT;
  }
}

/** 用 CSS zoom 缩放整个界面：所有硬编码 px 字号 / 间距一起放大，不改任何组件样式。
 *  同时写一份 --ui-scale 给需要按缩放收敛宽高的容器（如设置页）用。 */
function applyScale(scale: number) {
  try {
    const el = document.documentElement;
    el.style.zoom = String(scale);
    el.style.setProperty("--ui-scale", String(scale));
  } catch {
    // 极老内核不支持 zoom：忽略，不影响主流程
  }
}

/** 浏览器预览没有原生窗口，跳过标题栏同步 */
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function readStored(): ThemeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** 主题过渡计时器：连续切换时只保留最后一次的清理 */
let animTimer: number | undefined;

/**
 * 给 <html> 临时挂 `theme-anim`（见 App.vue），让所有元素颜色在 0.28s 内平滑过渡，
 * 结束即移除，避免全局常驻 transition 拖慢 hover 等交互。
 */
function startThemeTransition() {
  const root = document.documentElement;
  // 系统开启「减少动态效果」时不做过渡
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  root.classList.add("theme-anim");
  // 强制一次样式刷新：让 transition 在颜色变更前生效；
  // 否则同一帧里加 class + 改 data-theme 不会触发过渡（只有终态）
  void root.offsetHeight;
  window.clearTimeout(animTimer);
  animTimer = window.setTimeout(() => root.classList.remove("theme-anim"), 360);
}

function apply(mode: ThemeMode, animate = true) {
  if (animate) startThemeTransition();
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
  // 原生标题栏同步：Windows 标题栏深浅由窗口主题决定，
  // 不同步的话儿童模式切浅色后标题栏仍是深色
  if (DESKTOP) {
    getCurrentWindow()
      .setTheme(mode)
      .catch(() => {
        // 个别平台不支持设置窗口主题：忽略，不影响页面内主题
      });
  }
}

/** 主题色（强调色）预设：V8.4.44 起不再写死单一蓝紫，由客户自己在设置里选。
 *  只换「强调色」两档（常态 / 悬停），底色与文字灰阶不动 —— 换色不会破坏可读性。 */
export const ACCENT_PRESETS = [
  { key: "azure",  label: "亮蓝", accent: "#4d6bfe", hover: "#3b5bdb" },
  { key: "cyan",   label: "青",   accent: "#22b8cf", hover: "#15aabf" },
  { key: "green",  label: "绿",   accent: "#37b24d", hover: "#2f9e44" },
  { key: "amber",  label: "琥珀", accent: "#f59f00", hover: "#e08e00" },
  { key: "violet", label: "紫",   accent: "#8b5cf6", hover: "#7c3aed" },
  { key: "rose",   label: "玫红", accent: "#f43f5e", hover: "#e11d48" },
] as const;
export type AccentKey = (typeof ACCENT_PRESETS)[number]["key"];

const ACCENT_KEY = "webtoexe.theme.accent";

function readAccent(): AccentKey {
  try {
    const raw = localStorage.getItem(ACCENT_KEY);
    if (raw && ACCENT_PRESETS.some((p) => p.key === raw)) return raw as AccentKey;
  } catch {
    /* 忽略 */
  }
  return "azure";
}

/** 把强调色写进 CSS 变量：App.vue 里 --accent / --accent-hover 的默认值即被覆盖 */
function applyAccent(key: AccentKey) {
  const p = ACCENT_PRESETS.find((x) => x.key === key) ?? ACCENT_PRESETS[0];
  const el = document.documentElement;
  el.style.setProperty("--accent", p.accent);
  el.style.setProperty("--accent-hover", p.hover);
}

export const useThemeStore = defineStore("theme", {
  state: () => ({
    mode: readStored() as ThemeMode,
    /**
     * 用户自己选的主题（真源，落 localStorage）。
     * 儿童模式 / 开发者模式的「强制深浅」只改 mode，不动 userMode；
     * 退出时 restoreUser() 按这里恢复 —— 不再用内存快照，
     * 避免多次进出模式后把平台恢复成错误的浅/深色。
     */
    userMode: readStored() as ThemeMode,
    /** 界面缩放：1 = 100%，设置页「界面字号」可调，持久化到 localStorage */
    uiScale: readStoredScale(),
    /** 主题色（强调色）：客户在设置里自选，重启仍生效 */
    accent: readAccent() as AccentKey,
  }),
  getters: {
    isDark: (state) => state.mode === "dark",
    /** 按钮图标显示“将切换到的目标主题” */
    toggleIcon: (state) => (state.mode === "dark" ? "☀️" : "🌙"),
    toggleTitle: (state) =>
      state.mode === "dark" ? "切换到浅色主题" : "切换到深色主题",
  },
  actions: {
    /** 应用启动时调用；已在 setup 阶段执行，不会出现闪白，也不做过渡动画 */
    init() {
      apply(this.mode, false);
      applyScale(this.uiScale);
      applyAccent(this.accent);
    },
    /** 换主题色：立即生效并记忆（客户自己改，不写死品牌色） */
    setAccent(key: AccentKey) {
      this.accent = key;
      applyAccent(key);
      apply(this.mode, false); // 重挂一遍深浅主题，避免覆盖层残留
      try {
        localStorage.setItem(ACCENT_KEY, key);
      } catch {
        /* 本地存储不可用：本次仍生效 */
      }
      void import("./memory").then((m) =>
        m.useMemoryStore().rememberPref(
          "ui.accent",
          ACCENT_PRESETS.find((p) => p.key === key)?.label ?? key,
        ),
      );
    },
    /** 调整界面字号（0.9 ~ 1.25），立即生效并记忆 */
    setUiScale(scale: number) {
      const next = Math.min(SCALE_MAX, Math.max(SCALE_MIN, scale));
      this.uiScale = next;
      applyScale(next);
      try {
        localStorage.setItem(SCALE_KEY, String(next));
      } catch {
        // 本地存储不可用：本次仍然生效
      }
      void import("./memory").then((m) =>
        m.useMemoryStore().rememberPref("ui.fontScale", `${Math.round(next * 100)}%`),
      );
      // 缩放会改变右栏网页容器的布局尺寸：等一帧后重新下发原生 Webview 矩形，
      // 避免「界面放大了、网页区还停在旧位置」。
      void import("./webchat").then((m) => m.useWebchatStore().updateBounds(true)).catch(() => null);
    },
    /** 恢复默认外观：界面字号回到标准档、主题色回到默认亮蓝 */
    resetAppearance() {
      this.setAccent("azure");
      this.setUiScale(SCALE_DEFAULT);
    },
    /** 蒙层/引导结束、模式切换完成后强制重新挂一遍主题，
     *  避免覆盖层存在期间的 CSS 变量残留导致"花屏"；无过渡动画，静默完成 */
    refresh() {
      apply(this.mode, false);
    },
    toggle() {
      // 儿童模式强制浅色、开发者模式强制深色：禁止手动切换（App.vue 的系统调用走 setMode，不受限制）
      if (useKidmodeStore().enabled || useDevmodeStore().enabled) return;
      this.setMode(this.mode === "dark" ? "light" : "dark");
    },
    /**
     * 指定主题。persist=false 用于「儿童模式临时强制浅色」这类系统行为：
     * 只改当前显示，不写 localStorage，退出儿童模式后用户原偏好原样恢复。
     */
    setMode(mode: ThemeMode, persist = true) {
      if (this.mode === mode) return;
      this.mode = mode;
      if (persist) {
        // 用户手动切主题才算「真源」：模式强制切换（persist=false）不写这里
        this.userMode = mode;
        try {
          localStorage.setItem(STORAGE_KEY, mode);
        } catch {
          // 本地存储不可用时本次切换仍然生效，只是不记忆
        }
        // 记忆管理 Agent（场景 B）：用户手动切主题 → 沉淀进偏好库，重启后仍能想起
        void import("./memory").then((m) =>
          m.useMemoryStore().rememberPref("ui.theme", mode === "dark" ? "深色" : "浅色"),
        );
      }
      apply(mode);
    },
    /**
     * 退出「模式强制深浅」（儿童/开发者）时恢复用户自己的主题。
     * 真源是 userMode（来自 localStorage），不是某次进入模式时的内存快照：
     * 多次进出模式、或两个模式叠用，也不会把平台恢复成错误的浅/深色。
     */
    restoreUser() {
      if (this.mode !== this.userMode) this.setMode(this.userMode, false);
    },
  },
});
