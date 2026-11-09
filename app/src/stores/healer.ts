// 自举修复专家（Healer）：Guardian 判定核心受损后唤醒，读源码 → 生成补丁 → 重编译。
//
// 骨架阶段（v5.1.0）：默认静默。只有用户在设置页开启「开发者自举模式」并绑定源码根后，
// 才会真正改代码；否则只写一条日志，绝不误伤正常运行。
import { defineStore } from "pinia";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";
import { useBootstrapStore } from "./bootstrap";

export const useHealerStore = defineStore("healer", {
  state: () => ({
    /** 正在自愈（防止 Guardian 反复唤醒造成并发改码） */
    awake: false,
    lastReason: "",
    lastResult: "" as "" | "done" | "skipped" | "failed",
  }),
  actions: {
    /** 唤醒：reason 为 Guardian 给出的受损原因 */
    async wake(reason: string) {
      if (this.awake) return;
      const log = useLogStore();
      const toast = useToastStore();
      const boot = useBootstrapStore();
      this.lastReason = reason;

      await boot.loadConfig();
      if (!boot.config.enabled || !boot.config.sourceRoot.trim()) {
        // 自愈开关未开启：只记录，不改任何代码（防止误伤）
        this.lastResult = "skipped";
        log.push(
          "HEALER",
          `🏥 检测到系统核心异常（${reason}），自愈开关未开启，已跳过自动修复`,
          "warn",
        );
        return;
      }

      this.awake = true;
      log.push("HEALER", "🏥 正在为平台进行自举修复，打上补丁并重新编译...", "warn");
      try {
        // 复用既有自举闭环：捕获报错 → 读源码 → 副脑生成补丁 → 备份写入 → 重新打包 → 失败回滚
        await boot.captureAndFix();
        if (boot.stage === "done") {
          this.lastResult = "done";
          // 安装包已生成：交给既有「一键重启并应用更新」逻辑完成收尾
          toast.push("✅ 自愈完成，新版本即将重启应用。", 8000);
          log.push("HEALER", "✅ 自愈完成，补丁已合入并重新打包成功", "ok");
        } else {
          this.lastResult = "failed";
          log.push("HEALER", "❌ 自愈未完成：补丁未通过验证，已按原有逻辑回滚", "err");
        }
      } catch (e) {
        this.lastResult = "failed";
        log.push("HEALER", `❌ 自愈中断：${e}`, "err");
      } finally {
        this.awake = false;
      }
    },
  },
});
