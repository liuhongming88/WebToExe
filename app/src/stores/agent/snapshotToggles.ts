// agent store 的「快照回滚 + 界面开关」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createSnapshotToggleActions()` 展开。
// 依赖：project/build/log store、api/invoke、agentPrompts 常量。
import { api, errMsg } from "../../api/invoke";
import {
  PIN_SITE_KEY,
  DEBATE_UI_KEY,
  SOURCE_REVIEW_UI_KEY,
} from "../agentPrompts";
import { useProjectStore } from "../project";
import { useBuildStore } from "../build";
import { useLogStore } from "../log";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface SnapshotToggleCtx {
  failHistory: Array<{ error: string; code: string }>;
  compileFailCount: number;
  phase: string;
  pinnedSite: string | null;
  debateUiOn: boolean;
  debateEnabled: boolean;
  debateCfgEnabled: boolean;
  sourceReviewUiOn: boolean;
}

export function createSnapshotToggleActions() {
  return {
    /** 检查点（M1-D）：列出当前可回滚的轮次并写入日志，供「回到第 N 轮」使用 */
    async logSnapshots(this: SnapshotToggleCtx): Promise<void> {
      const root = useProjectStore().root;
      if (!root) return;
      try {
        const snaps = await api.listSnapshots(root);
        if (snaps.length > 0) {
          const latest = snaps[snaps.length - 1];
          useLogStore().push(
            "SNAP",
            `已自动快照第 ${latest.round} 轮（${latest.files.length} 个文件）${snaps.length > 1 ? `；可回到第 ${snaps[0]?.round}~${latest.round} 轮` : ""}`,
            "info",
          );
        }
      } catch {
        /* 快照列表失败不打断失败处理主流程 */
      }
    },

    /**
     * 回到第 N 轮（M1-D 检查点回滚）：还原该轮快照的文件 → 重读源码 → 重新构建。
     * 回滚后该轮及更新轮的快照目录由后端删除，防止「回滚后再回滚到未来」的悖论。
     */
    async rollbackTo(this: SnapshotToggleCtx, round: number): Promise<boolean> {
      const log = useLogStore();
      const project = useProjectStore();
      if (!project.root) {
        log.push("SNAP", "没有打开的项目，无法回滚", "err");
        return false;
      }
      try {
        const restored = await api.rollbackSnapshot(project.root, round);
        if (!restored || restored.length === 0) {
          log.push("SNAP", `第 ${round} 轮没有可还原的文件`, "warn");
          return false;
        }
        log.push("SNAP", `已回到第 ${round} 轮，还原 ${restored.length} 个文件：${restored.slice(0, 5).join("、")}${restored.length > 5 ? " 等" : ""}`, "ok");
        // 回滚后以磁盘上的真实内容为准：清失败历史，避免旧报错误导下一轮修复
        this.failHistory = [];
        this.compileFailCount = 0;
        // 重读工程源码并立即重新构建验证（build.start 内部会按 src/ 实际文件选择流水线）
        const build = useBuildStore();
        this.phase = "compiling";
        await build.start(project.root);
        return true;
      } catch (e) {
        log.push("SNAP", `回滚失败：${errMsg(e)}`, "err");
        return false;
      }
    },

    /** 对话框「模型」菜单："" = 自动路由；其余为手动指定的网页站点 id（持久化） */
    pinSite(this: SnapshotToggleCtx, siteId: string) {
      this.pinnedSite = siteId;
      localStorage.setItem(PIN_SITE_KEY, siteId);
      useLogStore().push(
        "ROUTER",
        siteId ? `模型已手动指定：${siteId}（下次发送将跳过智能路由）` : "模型已切回自动路由",
        "ok",
      );
    },

    /** 中栏 ⚔️ 辩论模式开关：立即生效并跨会话持久化 */
    toggleDebate(this: SnapshotToggleCtx) {
      this.debateUiOn = !this.debateUiOn;
      localStorage.setItem(DEBATE_UI_KEY, this.debateUiOn ? "1" : "0");
      this.debateEnabled = this.debateCfgEnabled || this.debateUiOn;
      useLogStore().push(
        "DEBATE",
        this.debateUiOn
          ? "⚔️ 华山论剑已开启：主脑代码先交审查员检阅，通过后才编译"
          : "华山论剑已关闭：恢复生成后直接编译",
        this.debateUiOn ? "ok" : "info",
      );
    },

    /** 交付前源码审核开关：编译+探针+验收全过后，让审查员再读一遍代码查语义缺陷 */
    toggleSourceReview(this: SnapshotToggleCtx) {
      this.sourceReviewUiOn = !this.sourceReviewUiOn;
      localStorage.setItem(SOURCE_REVIEW_UI_KEY, this.sourceReviewUiOn ? "1" : "0");
      useLogStore().push(
        "DEBATE",
        this.sourceReviewUiOn
          ? "🔍 交付前源码审核已开启：产物交付前审查员复核语义正确性（严重缺陷才打回，不阻断交付）"
          : "交付前源码审核已关闭：验证通过后直接交付",
        this.sourceReviewUiOn ? "ok" : "info",
      );
    },
  };
}
