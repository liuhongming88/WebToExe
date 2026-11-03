// 深浅色主题：切换根元素上的 data-theme，由 App.vue 的 CSS 变量生效。
// 选择保存在 localStorage，重启后自动恢复。
import { defineStore } from "pinia";

export type ThemeMode = "dark" | "light";

const STORAGE_KEY = "webtoexe.theme";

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
      this.mode = this.mode === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(STORAGE_KEY, this.mode);
      } catch {
        // 本地存储不可用时本次切换仍然生效，只是不记忆
      }
      apply(this.mode);
    },
  },
});
