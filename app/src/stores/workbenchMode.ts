// 工作台档位：儿童 / 专业 / 开发者 —— **单一真源**。
//
// 为什么需要这个文件：档位不是一个 `mode` 枚举，而是由 `kid.enabled` + `dev.enabled`
// 两个布尔**派生**出来的。此前派生表达式 `kid.enabled ? "kid" : dev.enabled ? "dev" : "pro"`
// 在 ModeSwitch / MainLayout / App / TitleBar / agentPrompts / scout / webchat **7+ 处各写一遍**，
// 改档位语义要改七处，是典型漂移温床（dashboard.html 就是这么陈旧三周没人发现的）。
//
// 现在所有地方都消费这里的 `mode`，档位优先级只写一次：儿童 > 开发者 > 专业。
//
// 注意与 `sessionMode`（chat/build）的区别：那是**正交的用途维度**（聊天 vs 出代码），
// 管的是「这次干什么」；本文件管的是「现在是谁在用、放任度多高」。
import { defineStore } from "pinia";
import { useKidmodeStore } from "./kidmode";
import { useDevmodeStore } from "./devmode";

export type WorkbenchMode = "kid" | "dev" | "pro";

export const useWorkbenchModeStore = defineStore("workbenchMode", {
  getters: {
    /**
     * 当前档位（派生，勿在外部重复这个三元表达式）。
     * 互斥由 ModeSwitch 保证（切儿童会关 dev），但这里仍按优先级兜底：
     * 若 kid 与 dev 同时为真（理论不该发生），儿童优先。
     */
    mode(): WorkbenchMode {
      const kid = useKidmodeStore();
      const dev = useDevmodeStore();
      return kid.enabled ? "kid" : dev.enabled ? "dev" : "pro";
    },
    isKid(): boolean {
      return this.mode === "kid";
    },
    isDev(): boolean {
      return this.mode === "dev";
    },
    isPro(): boolean {
      return this.mode === "pro";
    },
    /** 中文标签，日志/提示里统一用它，避免各处自己拼「儿童模式/开发者模式/专业模式」 */
    label(): string {
      return this.mode === "kid" ? "儿童模式" : this.mode === "dev" ? "开发者模式" : "专业模式";
    },
  },
});
