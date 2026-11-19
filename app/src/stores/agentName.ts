// 智能体大脑命名 store：用户首次安装时给智能体起个名字（可选，留空默认 WebToExeLhm）。
// 落盘 localStorage，重启不丢；设置页也可改。
import { defineStore } from "pinia";

const LS_KEY = "webtoexe.agentDisplayName";

/** 默认品牌名（用户没命名时 fallback） */
export const DEFAULT_AGENT_NAME = "WebToExeLhm";

function readName(): string {
  try {
    const v = localStorage.getItem(LS_KEY);
    if (!v) return DEFAULT_AGENT_NAME;
    const trimmed = v.trim();
    // 非法字符过滤：只保留中英文数字空格 + 常用符号（- _ .）
    const clean = trimmed.replace(/[^\w\u4e00-\u9fa5\s\-_.]/g, "");
    return clean || DEFAULT_AGENT_NAME;
  } catch {
    return DEFAULT_AGENT_NAME;
  }
}

function writeName(name: string): void {
  try {
    localStorage.setItem(LS_KEY, name);
  } catch {
    /* 存储失败（隐私模式/配额满）不阻塞主流程 */
  }
}

export const useAgentNameStore = defineStore("agentName", {
  state: () => ({
    /** 用户命名的智能体大脑显示名（默认 WebToExeLhm） */
    displayName: readName(),
    /** 用户是否已命名（false = 首次安装未命名，走默认） */
    customized: localStorage.getItem(LS_KEY) !== null,
  }),
  getters: {
    /** 对外展示名（ConsolePanel / 设置页 / 关于面板 都用这个） */
    label(state): string {
      return state.displayName || DEFAULT_AGENT_NAME;
    },
  },
  actions: {
    /** 设置名称（首次命名 / 设置页修改 都走这里） */
    set(name: string): void {
      const clean = name.trim().replace(/[^\w\u4e00-\u9fa5\s\-_.]/g, "");
      this.displayName = clean || DEFAULT_AGENT_NAME;
      this.customized = clean.length > 0;
      writeName(this.displayName);
    },
    /** 重置为默认（设置页「恢复默认」按钮用） */
    reset(): void {
      this.displayName = DEFAULT_AGENT_NAME;
      this.customized = false;
      writeName(DEFAULT_AGENT_NAME);
    },
  },
});
