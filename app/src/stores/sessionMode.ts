// 会话用途模式：聊天咨询 / 编程生成。
//
// 与「专业 / 儿童 / 开发者」是**正交的两个维度**：
// - devmode 管「放任度」（AI 能自己动多少东西）
// - sessionMode 管「用途」（这次是聊天，还是要出代码）
//
// 聊天模式：网页可见，只当聊天助手，不抓代码、不自动编译、剪贴板只监控不注入。
// 编程模式：「编程」只有一套 = 开发者终端（网页收起、需求直发 API、代码直接落盘），
// 网页本身退化成可开合的一个插件（点 💬 就回聊天、把网页放回来）。
import { defineStore } from "pinia";

export type SessionMode = "chat" | "build";

const KEY = "webtoexe.sessionMode";

/**
 * 开机即终端：引导已完成后默认直接落在「开发者终端」（编程只有这一套，网页当插件点 💬 再开）。
 * 首次安装（引导未完成）仍落聊天——引导卡与开发者模式互斥，先完成命名/项目再进终端。
 */
function readMode(): SessionMode {
  try {
    if (localStorage.getItem("webtoexe.has_logged_in") !== "1") return "chat";
    return "build";
  } catch {
    return "chat";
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
