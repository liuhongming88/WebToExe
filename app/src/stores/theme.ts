// 深浅色主题：切换根元素上的 data-theme，由 App.vue 的 CSS 变量生效。
// 选择保存在 localStorage，重启后自动恢复。
import { defineStore } from "pinia";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useKidmodeStore } from "./kidmode";

export type ThemeMode = "dark" | "light";

const STORAGE_KEY = "webtoexe.theme";

/** 浏览器预览没有原生窗口，跳过标题栏同步 */
const DESKTOP = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function readStored(): ThemeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function apply(mode: ThemeMode) {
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

export const useThemeStore = defineStore("theme", {
  state: () => ({
    mode: readStored() as ThemeMode,
  }),
  getters: {
    isDark: (state) => state.mode === "dark",
    /** 按钮图标显示“将切换到的目标主题” */
    toggleIcon: (state) => (state.mode === "dark" ? "☀️" : "🌙"),
    toggleTitle: (state) =>
      state.mode === "dark" ? "切换到浅色主题" : "切换到深色主题",
  },
  actions: {
    /** 应用启动时调用；已在 setup 阶段执行，不会出现闪白 */
    init() {
      apply(this.mode);
    },
    toggle() {
      // 儿童模式强制浅色：禁止手动切换（标题栏变黑会与粉色界面割裂）；
      // App.vue 里进出儿童模式的系统调用走 setMode，不受此限制
      if (useKidmodeStore().enabled) return;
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
        try {
          localStorage.setItem(STORAGE_KEY, mode);
        } catch {
          // 本地存储不可用时本次切换仍然生效，只是不记忆
        }
      }
      apply(mode);
    },
  },
});
