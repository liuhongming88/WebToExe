// 会话用途模式：聊天咨询 / 编程生成。
//
// 与「专业 / 儿童 / 开发者」是**正交的两个维度**：
// - devmode 管「放任度」（AI 能自己动多少东西）
// - sessionMode 管「用途」（这次是聊天，还是要出代码）
//
// 聊天模式：网页只当聊天助手，不抓代码、不自动编译、剪贴板不注入。
// 编程模式：网页可收起，代码走「剪贴板 → 预览 → 按需编译」，不再 DOM 抓取。
import { defineStore } from "pinia";

export type SessionMode = "chat" | "build";

const KEY = "webtoexe.sessionMode";

/** 默认 build：保持现有行为，不惊吓老用户；聊天由用户主动切换。 */
function readMode(): SessionMode {
  try {
    return localStorage.getItem(KEY) === "chat" ? "chat" : "build";
  } catch {
    return "build";
  }
}

export const useSessionModeStore = defineStore("sessionMode", {
  state: () => ({
    mode: readMode(),
  }),
  getters: {
    isChat: (s): boolean => s.mode === "chat",
    isBuild: (s): boolean => s.mode === "build",
  },
  actions: {
    setMode(m: SessionMode) {
      if (this.mode === m) return;
      this.mode = m;
      try {
        localStorage.setItem(KEY, m);
      } catch {
        /* 隐私模式/存储禁用时忽略：本会话内仍生效 */
      }
    },
    toggle() {
      this.setMode(this.mode === "chat" ? "build" : "chat");
    },
  },
});
