// 代码摄入 store：所有「把一段代码写入项目并编译」的入口都收敛到这里。
// 对话代码块、剪贴板监听、以及未来的内嵌网页注入，都调用 apply()。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { useBuildStore } from "./build";
import { useLogStore } from "./log";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { useSkillsStore } from "./skills";

export type CodeSource = "chat" | "clipboard" | "webview";

export interface PendingCode {
  code: string;
  bytes: number;
  source: CodeSource;
}

export const useIngestStore = defineStore("ingest", {
  state: () => ({
    /** 待用户确认的代码（目前由剪贴板监听触发） */
    pending: null as PendingCode | null,
    applying: false,
  }),
  actions: {
    offer(code: string, source: CodeSource) {
      this.pending = { code, bytes: code.length, source };
    },
    dismiss() {
      this.pending = null;
    },
    /** 写入 <root>/src/main.cpp 并开始构建；label 用于版本历史（如「第 2 轮」）；返回给用户看的提示文案 */
    async apply(code: string, label?: string): Promise<string> {
      const project = useProjectStore();
      const build = useBuildStore();
      if (!project.root) return "请先在左侧栏点「＋ 新建项目」，选择项目目录";
      if (build.busy) return "构建进行中，请等当前任务结束后再试";

      this.applying = true;
      try {
        // 顶栏可能还是「待校验」：目录不存在就先拦下，别把代码写到不存在的路径
        if ((await project.validate()) === "unusable") {
          return `项目目录不可用：${project.errors[0] ?? "请重新选择项目目录"}`;
        }
        // 写入前自动备份当前 src/ 到历史版本（一键回滚的数据源）；
        // 首次写入项目为空时后端返回 HISTORY_EMPTY，静默跳过即可
        try {
          await api.saveCodeHistory(project.root, `写入前备份 · ${label ?? "手动"}`);
        } catch {
          // 无源码可备份：新项目首轮写入，不阻断
        }
        // 挂载 python.md 技能时写入 src/main.py，否则写入 src/main.cpp
        const r = await api.writeCode(project.root, code, useSkillsStore().language);
        if (r.diff) {
          // Diff 增量：预览展示打补丁后的完整源码，REPLACE 行做绿色高亮
          usePreviewStore().setPatched(r.diff.newCode, label, {
            applied: r.diff.applied,
            addedLines: r.diff.addedLines,
          });
        } else {
          usePreviewStore().set(code, label);
        }
        await project.validate(); // 写入后刷新顶栏 chip（空 src/ → 有效）
        if (r.selfUpdate) {
          // 自举写入：目标就是平台自身源码，不崩溃；提示生效方式
          useLogStore().push(
            "SYS",
            "已写入平台自身源码目录：前端改动会热重载，Rust 端改动需重启平台（结束 dev 后重新执行 npx tauri dev）",
            "warn",
          );
        }
        await build.start(project.root);
        if (build.startError) return build.startError;
        const totalBytes = r.files.reduce((a, f) => a + f.bytes, 0);
        const fileList = r.files.map((f) => f.path.split(/[\\/]/).pop()).join(", ");
        const entry = r.entryPath.split(/[\\/]/).pop();
        const header = r.diff
          ? `已应用补丁 ${r.diff.applied} 处（${entry}），已开始构建`
          : r.files.length > 1
            ? `已写入 ${r.files.length} 个文件（共 ${(totalBytes / 1024).toFixed(1)} KB）：${fileList}，入口 ${entry}`
            : `已写入 ${r.entryPath}（${totalBytes} B），已开始构建`;
        const bak = r.backup
          ? `；旧版入口文件已备份为 ${r.backup.split(/[\\/]/).pop()}`
          : "";
        return header + bak;
      } catch (e) {
        // Diff 补丁没命中本地文件：带上固定前缀，让 agent 自动降级为「输出完整代码」
        if ((e as { code?: string } | null)?.code === "DIFF_FALLBACK_FULL") {
          return `补丁未能应用：${errMsg(e)}`;
        }
        return errMsg(e);
      } finally {
        this.applying = false;
      }
    },
  },
});
