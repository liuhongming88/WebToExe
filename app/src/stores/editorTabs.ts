// 编辑器多标签 store：只存元数据（路径 + 脏/过期标记）与切换信号，
// Monaco 的 ITextModel / ViewState 由 CodePreview 自己持有——避免懒加载的
// monaco 运行时被 Pinia 反向依赖。ProjectFilesPanel 负责开/关/改名/删除/排序，
// CodePreview 监听 switchSeq / reloadSeq / remapSeq / pruneSeq 执行模型操作。
import { defineStore } from "pinia";

export interface EditorTab {
  path: string;
  dirty: boolean;
  /** 磁盘文件已被外部改动，提示用 ⟳ 重载 */
  stale: boolean;
}

/** 统一路径分隔符，避免 Windows 反斜杠与前端正斜杠不一致导致匹配失败 */
function normPath(p: string): string {
  return String(p || "").replace(/\\/g, "/");
}

export const useEditorTabsStore = defineStore("editorTabs", {
  state: () => ({
    tabs: [] as EditorTab[],
    /** 当前激活标签的路径；空串 = 无标签（AI 预览态） */
    active: "",
    /** 切换信号：递增驱动 CodePreview 切模型（即使路径未变也能重新激活） */
    switchSeq: 0,
    /** 重载信号：递增驱动 CodePreview 用 pendingCode 覆盖当前模型内容 */
    reloadSeq: 0,
    /** 待写入模型的代码（配合 reloadSeq，store 不依赖 monaco） */
    pendingCode: "",
    /** 重命名/移动信号：递增驱动 CodePreview 重键内部 Map 并同步激活路径 */
    remapSeq: 0,
    remapFrom: "",
    remapTo: "",
    remapIsDir: false,
    /** 路径 → 最近一次读到的内容（标签首次激活时据此新建模型） */
    codes: {} as Record<string, string>,
    /** 路径 → 最近一次已知磁盘字节数（外部变更检测基准） */
    diskBytes: {} as Record<string, number>,
    /** 关闭/删除后的模型清理信号：CodePreview 据此 dispose 对应 ITextModel */
    pruneSeq: 0,
    prunePrefix: "",
    pruneIsDir: false,
    pruneKeep: "",
  }),
  getters: {
    dirtyCount: (s) => s.tabs.filter((t) => t.dirty).length,
    staleCount: (s) => s.tabs.filter((t) => t.stale).length,
    activeTab: (s): EditorTab | null => s.tabs.find((t) => t.path === s.active) ?? null,
  },
  actions: {
    /** 发关闭清理信号（CodePreview 据 prunePrefix/pruneIsDir/pruneKeep 释放模型） */
    signalPrune(prefix: string, isDir: boolean, keep = "") {
      this.prunePrefix = normPath(prefix);
      this.pruneIsDir = isDir;
      this.pruneKeep = normPath(keep);
      this.pruneSeq++;
    },
    open(path: string, code: string, bytes?: number) {
      const p = normPath(path);
      if (!p) return;
      const t = this.tabs.find((x) => x.path === p);
      if (!t) this.tabs.push({ path: p, dirty: false, stale: false });
      else t.stale = false;
      this.codes[p] = code;
      if (typeof bytes === "number") this.diskBytes[p] = bytes;
      this.active = p;
      this.pendingCode = code;
      this.switchSeq++;
    },
    activate(path: string) {
      const p = normPath(path);
      if (!this.tabs.some((t) => t.path === p)) return;
      this.active = p;
      this.switchSeq++;
    },
    /** 取某标签最近一次读到的内容（未加载时回退空串） */
    codeFor(path: string): string {
      return this.codes[normPath(path)] ?? "";
    },
    /** 关闭标签，返回关闭后应激活的路径（空串表示没有标签了） */
    close(path: string): string {
      const p = normPath(path);
      const i = this.tabs.findIndex((t) => t.path === p);
      if (i < 0) return this.active;
      this.tabs.splice(i, 1);
      delete this.codes[p];
      delete this.diskBytes[p];
      this.signalPrune(p, false);
      if (this.active !== p) return this.active;
      const next = this.tabs[i] ?? this.tabs[i - 1] ?? null;
      this.active = next?.path ?? "";
      if (this.active) this.switchSeq++;
      return this.active;
    },
    /** 关闭除 path 外的其他标签 */
    closeOthers(path: string) {
      const p = normPath(path);
      if (!this.tabs.some((t) => t.path === p)) return;
      this.tabs = this.tabs.filter((t) => t.path === p);
      this.codes = Object.fromEntries(Object.entries(this.codes).filter(([k]) => k === p));
      this.diskBytes = Object.fromEntries(Object.entries(this.diskBytes).filter(([k]) => k === p));
      this.active = p;
      this.signalPrune("", true, p);
      this.switchSeq++;
    },
    /** 关闭全部标签 */
    closeAll() {
      this.tabs = [];
      this.codes = {};
      this.diskBytes = {};
      this.active = "";
      this.signalPrune("", true, "");
    },
    /** Ctrl+Tab 循环切换（dir=1 下一个，-1 上一个） */
    cycle(dir: 1 | -1) {
      const n = this.tabs.length;
      if (n < 2) return;
      const i = this.tabs.findIndex((t) => t.path === this.active);
      const next = (i + dir + n) % n;
      this.active = this.tabs[next].path;
      this.switchSeq++;
    },
    /** 标签拖拽排序：把 from 移到 to 的位置 */
    reorder(from: string, to: string) {
      const f = normPath(from);
      const t = normPath(to);
      if (!f || !t || f === t) return;
      const fi = this.tabs.findIndex((x) => x.path === f);
      const ti = this.tabs.findIndex((x) => x.path === t);
      if (fi < 0 || ti < 0) return;
      const [moved] = this.tabs.splice(fi, 1);
      this.tabs.splice(ti, 0, moved);
    },
    setDirty(path: string, dirty: boolean) {
      const t = this.tabs.find((x) => x.path === normPath(path));
      if (t) t.dirty = dirty;
    },
    isDirty(path: string): boolean {
      return this.tabs.find((x) => x.path === normPath(path))?.dirty ?? false;
    },
    setStale(path: string, stale: boolean) {
      const t = this.tabs.find((x) => x.path === normPath(path));
      if (t) t.stale = stale;
    },
    /** 记录磁盘字节数基准（保存/加载后调用），同时清除过期标记 */
    setDiskBytes(path: string, bytes: number) {
      const p = normPath(path);
      this.diskBytes[p] = bytes;
      const t = this.tabs.find((x) => x.path === p);
      if (t) t.stale = false;
    },
    /** 重新读取磁盘内容写入当前模型（标签栏 ⟳ 按钮） */
    reload(path: string, code: string, bytes?: number) {
      const p = normPath(path);
      this.active = p;
      this.pendingCode = code;
      this.codes[p] = code;
      if (typeof bytes === "number") this.diskBytes[p] = bytes;
      const t = this.tabs.find((x) => x.path === p);
      if (t) t.stale = false;
      this.reloadSeq++;
    },
    /** 重命名/移动后同步标签路径（目录则批量改子路径），并发重键信号 */
    remap(from: string, to: string, isDir: boolean) {
      const f = normPath(from);
      const t = normPath(to);
      if (!f || !t) return;
      const remapOne = (p: string): string => {
        if (p === f) return t;
        if (isDir && p.startsWith(`${f}/`)) return t + p.slice(f.length);
        return p;
      };
      for (const tab of this.tabs) tab.path = remapOne(tab.path);
      this.active = remapOne(this.active);
      const rekey = <V>(rec: Record<string, V>): Record<string, V> => {
        const next: Record<string, V> = {};
        for (const [k, v] of Object.entries(rec)) next[remapOne(k)] = v;
        return next;
      };
      this.codes = rekey(this.codes);
      this.diskBytes = rekey(this.diskBytes);
      this.remapFrom = f;
      this.remapTo = t;
      this.remapIsDir = isDir;
      this.remapSeq++;
    },
    /** 删除文件/目录后关闭相关标签 */
    closeUnder(path: string, isDir: boolean) {
      const p = normPath(path);
      if (!p) return;
      const hit = (x: string) => x === p || (isDir && x.startsWith(`${p}/`));
      const closedActive = hit(this.active);
      this.tabs = this.tabs.filter((t) => !hit(t.path));
      this.codes = Object.fromEntries(Object.entries(this.codes).filter(([k]) => !hit(k)));
      this.diskBytes = Object.fromEntries(Object.entries(this.diskBytes).filter(([k]) => !hit(k)));
      this.signalPrune(p, isDir);
      if (closedActive || !this.tabs.some((t) => t.path === this.active)) {
        this.active = this.tabs[this.tabs.length - 1]?.path ?? "";
        if (this.active) this.switchSeq++;
      }
    },
    /** 从持久化恢复：直接写入标签集合与内容，只发一次切换信号 */
    restore(entries: Array<{ path: string; code: string; bytes?: number }>, active: string) {
      const list = entries
        .map((e) => ({ path: normPath(e.path), code: e.code, bytes: e.bytes }))
        .filter((e) => !!e.path);
      this.tabs = list.map((e) => ({ path: e.path, dirty: false, stale: false }));
      this.codes = {};
      this.diskBytes = {};
      for (const e of list) {
        this.codes[e.path] = e.code;
        if (typeof e.bytes === "number") this.diskBytes[e.path] = e.bytes;
      }
      const a = normPath(active);
      this.active = this.tabs.some((t) => t.path === a) ? a : this.tabs[0]?.path ?? "";
      this.pendingCode = this.active ? this.codes[this.active] ?? "" : "";
      this.switchSeq++;
    },
    reset() {
      this.tabs = [];
      this.active = "";
      this.pendingCode = "";
      this.switchSeq = 0;
      this.reloadSeq = 0;
      this.remapSeq = 0;
      this.remapFrom = "";
      this.remapTo = "";
      this.remapIsDir = false;
      this.codes = {};
      this.diskBytes = {};
      this.pruneSeq = 0;
      this.prunePrefix = "";
      this.pruneIsDir = false;
      this.pruneKeep = "";
    },
  },
});
