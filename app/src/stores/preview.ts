// 代码预览 store：中栏展示最新抓取到（或写入）的代码，并保留最近几轮版本供对比回看。
import { defineStore } from "pinia";

export interface CodeVersion {
  /** 展示标签，如「第 2 轮」「手动抓取」 */
  label: string;
  code: string;
  ts: number;
}

const MAX_VERSIONS = 6;

/** 最近一次 Diff 增量的高亮信息（仅展示用，不参与版本比对） */
export interface PatchHighlight {
  applied: number;
  /** REPLACE 片段里的非空行（trim 后内容） */
  addedLines: string[];
}

/** 多重集行差：返回 { added, removed }（忽略顺序的近似 diff，足够展示改动量级） */
export function diffSummary(prev: string, next: string): { added: number; removed: number } {
  const count = new Map<string, number>();
  for (const l of prev.split("\n")) count.set(l, (count.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of next.split("\n")) {
    const n = count.get(l) ?? 0;
    if (n > 0) count.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of count.values()) removed += n;
  return { added, removed };
}

export const usePreviewStore = defineStore("preview", {
  state: () => ({
    code: "",
    versions: [] as CodeVersion[],
    /** 正在查看的版本下标；-1 表示最新 */
    viewing: -1,
    /** 最近一次 Diff 补丁的绿色高亮信息；全量写入时清空 */
    patch: null as PatchHighlight | null,
    /** 最近一次「文件已更新」时间戳与来源路径（CodePreview 右侧绿点提示，3 秒后自隐） */
    fileUpdatedAt: null as number | null,
    fileUpdatedPath: '',
  }),
  actions: {
    /** 多步状态机隔离（体验黑洞#3）：新需求开始时清空预览/版本/Diff 高亮，
     *  避免上一轮「分析（长文本）」或旧代码残留进本轮代码流步骤造成串台。 */
    reset() {
      this.code = "";
      this.versions = [];
      this.viewing = -1;
      this.patch = null;
      this.fileUpdatedAt = null;
      this.fileUpdatedPath = "";
    },
    set(code: string, label?: string) {
      if (!code) return;
      this.patch = null;
      const last = this.versions[this.versions.length - 1];
      if (last && last.code === code) {
        this.code = code;
        this.viewing = -1;
        return; // 与上一版完全相同，不重复记录
      }
      this.versions.push({
        label: label ?? `版本 ${this.versions.length + 1}`,
        code,
        ts: Date.now(),
      });
      if (this.versions.length > MAX_VERSIONS) {
        this.versions.splice(0, this.versions.length - MAX_VERSIONS);
      }
      this.code = code;
      this.viewing = -1;
    },
    /** 主脑 write_file / apply_patch 落盘后标记：驱动右侧「文件已更新」绿点 */
    markFileUpdated(path: string) {
      this.fileUpdatedPath = path;
      this.fileUpdatedAt = Date.now();
    },
    /** Diff 补丁应用成功：展示打补丁后的完整源码，并记下绿色高亮行 */
    setPatched(code: string, label: string | undefined, patch: PatchHighlight) {
      this.set(code, label);
      this.patch = patch;
    },
    /** 切换到历史版本查看；-1 回到最新 */
    view(index: number) {
      this.patch = null;
      if (index === -1) {
        const last = this.versions[this.versions.length - 1];
        this.code = last ? last.code : this.code;
        this.viewing = -1;
        return;
      }
      const v = this.versions[index];
      if (!v) return;
      this.code = v.code;
      this.viewing = index;
    },
  },
});
