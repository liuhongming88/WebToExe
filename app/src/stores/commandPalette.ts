// P0-3/P0-6 命令面板 / 快速打开 / 全局搜索的共享状态与匹配算法。
import { defineStore } from "pinia";

export type PaletteMode = "files" | "commands" | "search";

const RECENT_FILES_PREFIX = "wte.recentFiles:";
const RECENT_COMMANDS_KEY = "wte.recentCommands";
const MAX_RECENT_FILES = 30;
const MAX_RECENT_COMMANDS = 8;

function readJson<T>(key: string, fallback: T): T {
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 持久化失败不影响功能
  }
}

export const useCommandPaletteStore = defineStore("commandPalette", {
  state: () => ({
    open: false,
    mode: "files" as PaletteMode,
    /** 当前项目最近打开的文件（相对路径，最近在前） */
    recent: [] as string[],
    recentRoot: "",
    /** 最近使用的命令 id（最近在前） */
    recentCommands: readJson<string[]>(RECENT_COMMANDS_KEY, []),
  }),
  actions: {
    show(mode: PaletteMode = "files") {
      this.mode = mode;
      this.open = true;
    },
    hide() {
      this.open = false;
    },
    /** 读取某项目的最近文件（root 变化时重载） */
    loadRecent(root: string) {
      if (!root || this.recentRoot === root) return;
      this.recentRoot = root;
      this.recent = readJson<string[]>(`${RECENT_FILES_PREFIX}${root}`, []);
    },
    recordRecent(root: string, path: string) {
      if (!root || !path) return;
      this.loadRecent(root);
      this.recent = [path, ...this.recent.filter((p) => p !== path)].slice(0, MAX_RECENT_FILES);
      writeJson(`${RECENT_FILES_PREFIX}${root}`, this.recent);
    },
    recordCommand(id: string) {
      if (!id) return;
      this.recentCommands = [id, ...this.recentCommands.filter((x) => x !== id)].slice(
        0,
        MAX_RECENT_COMMANDS,
      );
      writeJson(RECENT_COMMANDS_KEY, this.recentCommands);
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

export interface Seg {
  text: string;
  hit: boolean;
}

/** 模糊匹配命中的字符下标（子序列）；空查询或不匹配返回空数组 */
export function fuzzyMatchIndices(text: string, query: string): number[] {
  const t = String(text || "").toLowerCase();
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const out: number[] = [];
  let ti = 0;
  for (const ch of q) {
    const idx = t.indexOf(ch, ti);
    if (idx < 0) return [];
    out.push(idx);
    ti = idx + 1;
  }
  return out;
}

/** 把连续命中/未命中字符合并成片段，供快速打开的路径高亮 */
export function fuzzyHighlight(text: string, query: string): Seg[] {
  const src = String(text || "");
  const idx = fuzzyMatchIndices(src, query);
  if (!idx.length) return [{ text: src, hit: false }];
  const set = new Set(idx);
  const segs: Seg[] = [];
  let buf = "";
  let curHit = set.has(0);
  for (let i = 0; i < src.length; i++) {
    const h = set.has(i);
    if (i === 0) {
      buf = src[0];
      curHit = h;
      continue;
    }
    if (h === curHit) {
      buf += src[i];
    } else {
      segs.push({ text: buf, hit: curHit });
      buf = src[i];
      curHit = h;
    }
  }
  if (buf) segs.push({ text: buf, hit: curHit });
  return segs;
}

/** 搜索命中行高亮：普通子串或正则，区分大小写可选；无效正则不抛错、整行不高亮 */
export function searchHighlight(
  text: string,
  query: string,
  opts?: { caseSensitive?: boolean; regex?: boolean },
): Seg[] {
  const src = String(text || "");
  const q = String(query || "");
  if (!q) return [{ text: src, hit: false }];
  const caseSensitive = opts?.caseSensitive ?? false;
  const segs: Seg[] = [];
  let last = 0;
  if (opts?.regex) {
    let re: RegExp;
    try {
      re = new RegExp(q, caseSensitive ? "g" : "gi");
    } catch {
      return [{ text: src, hit: false }];
    }
    for (const m of src.matchAll(re)) {
      const i = m.index ?? 0;
      const end = i + m[0].length;
      if (end <= i) continue; // 跳过零宽匹配
      if (i > last) segs.push({ text: src.slice(last, i), hit: false });
      segs.push({ text: src.slice(i, end), hit: true });
      last = end;
    }
    if (last < src.length) segs.push({ text: src.slice(last), hit: false });
    return segs.length ? segs : [{ text: src, hit: false }];
  }
  const hay = caseSensitive ? src : src.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();
  let from = 0;
  while (from <= hay.length) {
    const i = hay.indexOf(needle, from);
    if (i < 0) break;
    const end = i + needle.length;
    if (i > last) segs.push({ text: src.slice(last, i), hit: false });
    segs.push({ text: src.slice(i, end), hit: true });
    last = end;
    from = end;
  }
  if (last < src.length) segs.push({ text: src.slice(last), hit: false });
  return segs.length ? segs : [{ text: src, hit: false }];
}
