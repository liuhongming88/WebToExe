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
 * 开机姿态（2026-12-06 用户重新定调，覆盖 2026-12-05 的 F6「永远专业模式」）：
 *
 *   1) **首次安装 / 从未选过 → 专业模式**（chat，网页 AI 露出），这是主车道；
 *   2) **之后用户在本次会话里选了哪个模式，下次启动就按哪个模式**（记住用户的选择）。
 *
 * 与 2026-12-05 那版的关键差别：不再是「永远 chat」，而是「没选过才 chat」。
 * 那一版之所以干脆不读持久化，是因为 23:22 的故障链：上次停在终端 → 写入 build →
 * 下次开机按 build 强开 dev → `takeover = mounted && !dev.enabled` 恒为 false →
 * 网页输入框永远不接管。注意那条链真正的病灶是**模式与通道不一致**（界面说专业、
 * 实际 dev 开着），而不是「记住 build」本身。现在 MainLayout.onBootFinished 里
 * `if (mode.isBuild && !dev.enabled) dev.setEnabled(true)` 已经把「build ⇒ 强制开 dev」
 * 这条对齐补上了，所以恢复 build 不会再出现「网页看着在、其实永远不接管」的错位。
 *
 * 另外区分来源：只有**用户手动切换**才写盘（persist），平台为完成任务自动切通道
 * （例如 PPT 需求自动进开发者终端）走 persist:false，不污染「用户的选择」。
 */
function readMode(): SessionMode {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === "build" || raw === "chat") return raw;
  } catch {
    /* 隐私模式/存储禁用：按首次安装处理 */
  }
  return "chat";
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
    setMode(m: SessionMode, opts?: { persist?: boolean }) {
      if (this.mode === m) return;
      this.mode = m;
      // persist:false = 平台自动切通道，不覆盖「用户上次的选择」
      if (opts?.persist === false) return;
      try {
        localStorage.setItem(KEY, m);
      } catch {
        /* 隐私模式/存储禁用时忽略：本会话内仍生效 */
      }
    },
    toggle(opts?: { persist?: boolean }) {
      this.setMode(this.mode === "chat" ? "build" : "chat", opts);
    },
  },
});
