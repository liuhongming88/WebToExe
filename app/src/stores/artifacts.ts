// 产物 store：跨组件共享的构建产物列表（Pinia 单一数据源）。
//
// 解决「产物列表刷不出来」的根因：主脑 orchestrator://done 完成时，
// taskStore 只更新了任务状态，从未刷新产物列表，导致左侧产物栏空。
// 本 store 由 taskStore 的 done 回调触发 refresh()，并把 exe 数据压入
// Pinia 状态；ArtifactsPanel（产物栏）改从这里读，构建完成后即可渲染
// 出带【运行】图标的卡片。
import { defineStore } from "pinia";
import { listAllArtifacts, type Artifact } from "../api/invoke";

/** 系统内置图标（模式 logo / favicon）：构建时会拷进 dist，绝不能出现在「我的产物」 */
const SYSTEM_ASSET_NAMES = new Set(["kid_logo.png", "logo.png", "favicon.png"]);

function isSystemAsset(a: Artifact): boolean {
  const base = (a.name || "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return SYSTEM_ASSET_NAMES.has(base);
}

export const useArtifactsStore = defineStore("artifacts", {
  state: () => ({
    /** 产物列表（当前项目 + 最近项目，按修改时间倒序） */
    list: [] as Artifact[],
    /** 最近一次刷新的项目根（跨项目汇总时取当前项目） */
    root: "" as string,
    /** 刷新中（防止并发重复拉取） */
    refreshing: false,
    /** 系统通知点击后需要高亮的产物；版本号保证重复点击同一路径也会重新定位 */
    focusedPath: "",
    focusVersion: 0,
  }),
  actions: {
    /**
     * 刷新产物：汇总「当前项目 + 最近项目」dist/ 下的全部 exe/dll/apk。
     * root 传空时用上一次的 root（done 回调常复用项目根）。
     */
    async refresh(root?: string | null) {
      const target = root && root.trim() ? root : this.root;
      if (!target) return;
      if (this.refreshing) return; // 幂等：进行中不重复拉
      this.refreshing = true;
      try {
        this.list = (await listAllArtifacts(target)).filter((a) => !isSystemAsset(a));
        this.root = target;
      } catch {
        // listAllArtifacts 内部已吞掉单项目错误；到这里保底不清空
      } finally {
        this.refreshing = false;
      }
    },
    /** 系统通知深链：记录目标产物；面板据此展开、滚动并高亮。 */
    focus(path: string) {
      this.focusedPath = path;
      this.focusVersion += 1;
    },
    /** 切换项目时清空（避免短暂显示上个项目的产物） */
    clear() {
      this.list = [];
    },
  },
});
