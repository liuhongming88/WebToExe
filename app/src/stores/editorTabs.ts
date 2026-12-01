// 编辑器多标签 store：只存元数据（路径 + 脏标记）与切换信号，
// Monaco 的 ITextModel / ViewState 由 CodePreview 自己持有——避免懒加载的
// monaco 运行时被 Pinia 反向依赖。ProjectFilesPanel 负责开/关/改名/删除，
// CodePreview 监听 switchSeq / reloadSeq / remapSeq 执行真正的模型切换、重载与重键。
import { defineStore } from "pinia";

export interface EditorTab {
  path: string;
  dirty: boolean;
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
    /** 待写入模型的代码（配合 reloadSeq / open，store 不依赖 monaco） */
    pendingCode: "",
    /** 重命名/移动信号：递增驱动 CodePreview 重键内部 Map 并同步激活路径 */
    remapSeq: 0,
    remapFrom: "",
    remapTo: "",
    remapIsDir: false,
  }),
  getters: {
    dirtyCount: (s) => s.tabs.filter((t) => t.dirty).length,
    activeTab: (s): EditorTab | null => s.tabs.find((t) => t.path === s.active) ?? null,
  },
  actions: {
    open(path: string, code: string) {
      const p = normPath(path);
      if (!p) return;
      if (!this.tabs.some((t) => t.path === p)) this.tabs.push({ path: p, dirty: false });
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
    /** 关闭标签，返回关闭后应激活的路径（空串表示没有标签了） */
    close(path: string): string {
      const p = normPath(path);
      const i = this.tabs.findIndex((t) => t.path === p);
      if (i < 0) return this.active;
      this.tabs.splice(i, 1);
      if (this.active !== p) return this.active;
      const next = this.tabs[i] ?? this.tabs[i - 1] ?? null;
      this.active = next?.path ?? "";
      if (this.active) this.switchSeq++;
      return this.active;
    },
    setDirty(path: string, dirty: boolean) {
      const t = this.tabs.find((x) => x.path === normPath(path));
      if (t) t.dirty = dirty;
    },
    isDirty(path: string): boolean {
      return this.tabs.find((x) => x.path === normPath(path))?.dirty ?? false;
    },
    /** 重新读取磁盘内容写入当前模型（标签栏 ⟳ 按钮） */
    reload(path: string, code: string) {
      const p = normPath(path);
      this.active = p;
      this.pendingCode = code;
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
      this.tabs = this.tabs.filter((t) => !hit(t.path));
      if (!this.tabs.some((t) => t.path === this.active)) {
        this.active = this.tabs[this.tabs.length - 1]?.path ?? "";
        if (this.active) this.switchSeq++;
      }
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
    },
  },
});
