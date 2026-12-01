// 代码预览 store：中栏展示最新抓取到（或写入）的代码，并保留最近几轮版本供对比回看。
import { defineStore } from "pinia";
import { api } from "../api/invoke";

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
    /** 当前编辑器打开的项目文件相对路径（文件树/问题面板跳转用；空 = AI 生成预览，无磁盘文件） */
    activePath: "",
    /** 待跳转定位：seq 递增驱动 CodePreview 定位到指定行列 */
    jump: null as { path: string; line: number; column: number; seq: number } | null,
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
      this.activePath = "";
      this.jump = null;
    },
    set(code: string, label?: string) {
      if (!code) return;
      this.patch = null;
      // AI 整份写入 / 预览切换后不再对应某个磁盘文件；文件树打开会用 setActive 重新标定
      this.activePath = "";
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
    /** 打开磁盘文件到编辑器（文件树 / 问题面板共用）并标定当前文件路径 */
    setActive(code: string, path: string, label?: string) {
      this.set(code, label);
      this.activePath = path;
    },
    /**
     * 读取项目文件并打开到编辑器。编译器回传的路径可能只带文件名或大小写不一致，
     * 直读失败时按「路径后缀 / 文件名」在项目清单里兜底匹配。
     */
    async openFile(root: string, path: string, label?: string): Promise<boolean> {
      if (!root) return false;
      let target = String(path || "").replace(/\\/g, "/").replace(/^\.?\//, "");
      if (!target) return false;
      let f = (await api.readProjectFiles(root, [target])).files.find((x) => x.path === target);
      if (!f) {
        const base = (target.split("/").pop() || target).toLowerCase();
        const list = await api.listProjectFiles(root);
        const hit =
          list.find((x) => x.path === target) ??
          list.find((x) => x.path.toLowerCase().endsWith(`/${base}`)) ??
          list.find((x) => x.path.toLowerCase() === base);
        if (!hit) return false;
        target = hit.path;
        f = (await api.readProjectFiles(root, [target])).files.find((x) => x.path === target);
      }
      if (!f) return false;
      this.setActive(f.code, target, label ?? `文件 · ${target.split("/").pop() ?? target}`);
      return true;
    },
    /** 打开文件并请求编辑器定位到指定行列（问题面板点击） */
    async jumpTo(root: string, path: string, line: number, column = 1): Promise<boolean> {
      if (!(await this.openFile(root, path))) return false;
      // 用 openFile 归一化后的真实路径（编译器可能只给文件名，实际落到了 src/ 下）
      this.jump = {
        path: this.activePath || path,
        line: Math.max(1, line || 1),
        column: Math.max(1, column || 1),
        seq: (this.jump?.seq ?? 0) + 1,
      };
      return true;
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
