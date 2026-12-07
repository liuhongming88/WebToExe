// stores/livePreview.ts — 网页实时预览：本地 HTML 项目「改完即看」，不用先编译 exe。
//
// 数据流：list_project_files（带 mtime）→ 选入口 → iframe 指向磁盘文件（Tauri asset 协议）
//        → 定时比对变更指纹 → 变了就换 rev 重建 iframe。
// 只在「网页预览」面板可见时轮询（组件负责起停），store 本身不持有定时器。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import type { ProjectFileEntry } from "../api/types";
import {
  listHtmlEntries,
  pickHtmlEntry,
  previewStamp,
} from "../utils/livePreview";

const LS_AUTO = "webtoexe.preview.auto";
/** 每个项目记住手选的入口：{"E:/proj":"src/index.html"} */
const LS_ENTRIES = "webtoexe.preview.entries";

function readAuto(): boolean {
  try {
    return localStorage.getItem(LS_AUTO) !== "0";
  } catch {
    return true;
  }
}

function readEntryMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LS_ENTRIES);
    const obj = raw ? JSON.parse(raw) : null;
    return obj && typeof obj === "object" ? (obj as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeEntryMap(map: Record<string, string>) {
  try {
    localStorage.setItem(LS_ENTRIES, JSON.stringify(map));
  } catch {
    /* 持久化失败只影响「记住上次入口」，不影响预览 */
  }
}

export const useLivePreviewStore = defineStore("livePreview", {
  state: () => ({
    /** 当前预览的项目根（空 = 未选项目） */
    root: "",
    /** 当前入口相对路径（空 = 没有 HTML） */
    entry: "",
    /** 所有可选入口（下拉框） */
    candidates: [] as string[],
    /** 最近一次扫描到的项目文件（只用于算指纹，不直接展示） */
    files: [] as ProjectFileEntry[],
    /** 变更指纹：文件数 + 总字节 + 最新 mtime */
    stamp: "",
    /** iframe 重建计数：+1 即整帧重载 */
    rev: 0,
    /** 自动刷新开关（持久化） */
    auto: readAuto(),
    scanning: false,
    error: "",
    /** 上次刷新时间（毫秒） */
    lastRefreshAt: null as number | null,
  }),
  getters: {
    /** 是否有可用入口 */
    ready(state): boolean {
      return !!state.root && !!state.entry;
    },
  },
  actions: {
    setAuto(v: boolean) {
      this.auto = v;
      try {
        localStorage.setItem(LS_AUTO, v ? "1" : "0");
      } catch {
        /* 忽略持久化失败 */
      }
    },
    toggleAuto() {
      this.setAuto(!this.auto);
    },
    /** 立即刷新：重建 iframe（同时击穿文档缓存） */
    reload() {
      this.rev += 1;
      this.lastRefreshAt = Date.now();
    },
    /** 手选入口：记住选择并立即刷新 */
    selectEntry(entry: string) {
      if (!entry || entry === this.entry) return;
      this.entry = entry;
      const map = readEntryMap();
      map[this.root] = entry;
      writeEntryMap(map);
      this.reload();
    },
    /** 扫描项目：更新入口候选与指纹；项目为空/无 HTML 时给出可读空态 */
    async scan(root: string | null | undefined): Promise<void> {
      const next = String(root ?? "");
      this.root = next;
      this.error = "";
      if (!next) {
        this.entry = "";
        this.candidates = [];
        this.files = [];
        this.stamp = "";
        return;
      }
      this.scanning = true;
      try {
        const files = await api.listProjectFiles(next);
        this.files = files;
        const candidates = listHtmlEntries(files);
        this.candidates = candidates;
        const remembered = readEntryMap()[next];
        const picked =
          remembered && candidates.includes(remembered)
            ? remembered
            : pickHtmlEntry(files);
        this.entry = picked ?? "";
        this.stamp = previewStamp(files);
      } catch (e) {
        this.error = errMsg(e);
        this.entry = "";
        this.candidates = [];
        this.files = [];
        this.stamp = "";
      } finally {
        this.scanning = false;
      }
    },
    /**
     * 轮询：返回「项目是否变化」。
     * 入口文件被删除/新增时同步更新候选，避免预览停留在已删除的文件上。
     */
    async poll(): Promise<boolean> {
      if (!this.root) return false;
      try {
        const files = await api.listProjectFiles(this.root);
        const nextStamp = previewStamp(files);
        const changed = nextStamp !== this.stamp;
        this.files = files;
        this.stamp = nextStamp;
        const candidates = listHtmlEntries(files);
        if (candidates.join("\n") !== this.candidates.join("\n")) {
          this.candidates = candidates;
          if (!candidates.includes(this.entry)) {
            this.entry = pickHtmlEntry(files) ?? "";
          }
        }
        return changed;
      } catch {
        // 轮询失败（项目被移走 / 权限）不打断预览，等下一轮
        return false;
      }
    },
  },
});
