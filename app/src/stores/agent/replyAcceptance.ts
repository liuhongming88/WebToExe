// agent store 的「网页回复拦截 + 验收清单」action 簇：onWebReply / logAcceptance。
// 两者都是「收尾证据」而非主链路：一个拦吞噬标记、一个落确定性验收清单，
// 共同点是零副作用破坏（任何异常都静默跳过，绝不影响构建收尾）。
import { useDevmodeStore } from "../devmode";
import { useAutoScavengeStore } from "../autoScavenge";
import { useRequirementStore } from "../requirement";
import { useSkillsStore } from "../skills";
import { usePreviewStore } from "../preview";
import { useBuildStore } from "../build";
import { useLogStore } from "../log";
import { buildAcceptance, checkAcceptance } from "../acceptance";

export function createReplyAcceptanceActions() {
  return {
    /**
     * V6.3 网页 RPA 回复流标记拦截：主脑完整回复里若带吞噬标记
     * `{"action":"auto_install_exe","keyword":"xx"}`，交给 autoScavenge 全局 store 接管：
     * 隐藏标记原文 + 弹全局确认气泡；用户允许后由 store 跑搜索+封装编排。
     * 聊天层（chat.ts）渲染前也会再 strip 一次，保证标记文本绝不显示给用户。
     */
    onWebReply(p: { text: string }) {
      // 专业模式下平台不与用户交互：吞噬标记只由聊天层（chat.ts）strip 展示，
      // 不触发全局确认气泡；开发者模式才交给 autoScavenge 接管（确认 → 搜索 → 封装）。
      if (useDevmodeStore().enabled) {
        useAutoScavengeStore().scanWebReply(p.text);
      }
    },

    /**
     * G21 验收清单（零 token、确定性）：
     * 按本轮需求生成 3~6 条可核对项，用最终源码 + 构建/探针结果逐条判定并落日志。
     * 只做证据展示：任何异常都不影响构建成功收尾，绝不因此二次打回 AI。
     */
    logAcceptance() {
      try {
        const req = useRequirementStore();
        const goal =
          (req.spec?.goal || "").trim() ||
          req.recentDialogue[req.recentDialogue.length - 1] ||
          "";
        if (!goal.trim()) return;
        const language = useSkillsStore().language;
        // 【智能对齐 · 修复4】验收从意图唯一事实源取值：理解→执行→验收同源。
        const items = buildAcceptance(goal, {
          language,
          irFeatures: req.intentIR?.features ?? [],
          irExcluded: req.intentIR?.excluded ?? [],
        });
        const report = checkAcceptance(items, {
          code: usePreviewStore().code || "",
          language,
          buildOk: true,
          // APK 无法在 Windows 上运行探针 → 该项跳过；其余产物已在 proceedAfterBuild 探活通过
          probeOk: useBuildStore().currentType === "html_apk" ? undefined : true,
        });
        useLogStore().push("AGENT", `📋 ${report.summary}`, report.ok ? "ok" : "warn");
        for (const r of report.results) {
          if (r.status === "failed") {
            useLogStore().push("AGENT", `✗ 验收未通过 · ${r.item.label}：${r.evidence}`, "warn");
          }
        }
      } catch {
        /* 验收清单是附加证据，异常时静默跳过 */
      }
    },
  };
}
