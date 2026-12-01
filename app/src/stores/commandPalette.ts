// P0-3 命令面板 / 快速打开 / 全局搜索的共享状态与匹配算法。
import { defineStore } from "pinia";

export type PaletteMode = "files" | "commands" | "search";

export const useCommandPaletteStore = defineStore("commandPalette", {
  state: () => ({
    open: false,
    mode: "files" as PaletteMode,
  }),
  actions: {
    show(mode: PaletteMode = "files") {
      this.mode = mode;
      this.open = true;
    },
    hide() {
      this.open = false;
    },
  },
});

/**
 * 模糊匹配：返回 -1 表示不匹配，分值越高越相关。
 * - 连续命中加分（像 VS Code 的 quick open）
 * - 文件名/末尾路径命中额外加权
 */
export function fuzzyScore(text: string, query: string): number {
  const t = String(text || "").toLowerCase();
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 0;
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const ch of q) {
    const idx = t.indexOf(ch, ti);
    if (idx < 0) return -1;
    if (idx === ti) {
      streak += 1;
      score += 8 + streak * 2;
    } else {
      streak = 0;
      score += 1;
    }
    ti = idx + 1;
  }
  const base = t.split("/").pop() ?? t;
  if (base.includes(q)) score += 40;
  // 路径越长略降权，避免深层同名文件挤掉浅层
  return score - Math.min(40, t.length * 0.05);
}
