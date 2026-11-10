// 全局守护 Agent（Guardian）：熔断保护 + 外部技能安全审查 + 唤醒自举修复。
//
// 角色与阈值来自 public/agent_registry.json（改 JSON 即可调参，无需重编前端）：
//   - guardian_agent：编译 / API 请求超过 240 秒，或同一报错连续出现 2 次 → 强制熔断；
//     外部技能包下载前审计文件类型（真正的白名单校验在 Rust 端强制，不可绕过）。
//   - healer_agent：核心代码受损时被唤醒，读源码 → 生成补丁 → 重编译（骨架，默认静默）。
import { defineStore } from "pinia";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";
import { useBuildStore } from "./build";
import { useAgentStore } from "./agent";
import { useOrchestratorStore } from "./orchestrator";

export interface GuardianRole {
  id: string;
  name: string;
  role: string;
  triggers?: {
    timeoutMs?: number;
    repeatErrorTimes?: number;
    dangerousExt?: string[];
  };
  coreFiles?: string[];
  actions?: string[];
}

interface Registry {
  version?: string;
  agents?: Record<string, GuardianRole>;
}

/** 默认阈值：registry 读不到时兜底（240 秒 / 同一报错 2 次）
 * 副大脑超时已放宽到 60 秒 × 3 次尝试（最坏 ≈ 190 秒），看门狗必须留足余量，
 * 否则正常的专家救场会被误判成「卡死」反复熔断。 */
const DEFAULT_TIMEOUT_MS = 240000;
const DEFAULT_REPEAT = 2;
/** 轮询间隔：太频繁没必要，3 秒足够发现「卡死」 */
const POLL_MS = 3000;

export const useGuardianStore = defineStore("guardian", {
  state: () => ({
    /** registry 版本号（仅用于日志/排查） */
    registryVersion: "",
    agents: {} as Record<string, GuardianRole>,
    /** 是否已熔断（熔断期间不再重复触发） */
    tripped: false,
    tripReason: "",
    /** 当前被监控的长任务：编译 / AI 请求 */
    watching: null as { label: string; since: number } | null,
    timer: null as ReturnType<typeof setInterval> | null,
    /** 上一次报错签名与连续次数 */
    lastErrorSignature: "",
    errorRepeat: 0,
  }),
  getters: {
    guardian: (s): GuardianRole | null => s.agents.guardian_agent ?? null,
    healer: (s): GuardianRole | null => s.agents.healer_agent ?? null,
    timeoutMs(): number {
      return this.guardian?.triggers?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    },
    repeatTimes(): number {
      return this.guardian?.triggers?.repeatErrorTimes ?? DEFAULT_REPEAT;
    },
  },
  actions: {
    /** 加载角色注册表并启动看门狗（幂等：重复调用只生效一次） */
    async init() {
      if (this.timer) return;
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}agent_registry.json`);
        if (res.ok) {
          const data = (await res.json()) as Registry;
          this.registryVersion = data.version ?? "";
          this.agents = data.agents ?? {};
        }
      } catch {
        // 读不到注册表就用内置默认阈值，不阻塞启动
      }
      this.timer = setInterval(() => this.tick(), POLL_MS);
    },
    /** 看门狗心跳：编译或 AI 请求持续超过阈值 → 熔断 */
    tick() {
      if (this.tripped) return;
      const build = useBuildStore();
      const agent = useAgentStore();
      // 专家救场自带 60s × 3 次硬超时：看门狗重复计时只会把正常等待误判成「卡死」，
      // 因此救场期间暂停监控，由副大脑自己的超时机制兜底（超时会被静默跳过）。
      if (agent.apiFallbackBusy) {
        this.watching = null;
        return;
      }
      const label = build.busy ? "编译" : agent.reviewing ? "AI 请求" : "";
      if (!label) {
        this.watching = null;
        return;
      }
      if (!this.watching || this.watching.label !== label) {
        this.watching = { label, since: Date.now() };
        return;
      }
      if (Date.now() - this.watching.since >= this.timeoutMs) {
        this.trip(`${label}超过 ${Math.round(this.timeoutMs / 1000)} 秒未响应`);
      }
    },
    /** 记录编译报错签名：同一报错连续出现 N 次 → 熔断 */
    noteError(signature: string) {
      if (this.tripped || !signature) return;
      if (signature === this.lastErrorSignature) this.errorRepeat += 1;
      else {
        this.lastErrorSignature = signature;
        this.errorRepeat = 1;
      }
      if (this.errorRepeat >= this.repeatTimes) {
        this.trip(`同一报错连续出现 ${this.errorRepeat} 次`);
      }
    },
    /** 熔断：停掉自动流程、写日志、30 秒后自动复位 */
    trip(reason: string) {
      if (this.tripped) return;
      this.tripped = true;
      this.tripReason = reason;
      this.watching = null;
      useLogStore().push("GUARDIAN", `🛡️ 触发熔断保护，已阻止系统卡死。原因：${reason}`, "err");
      useToastStore().push("🛡️ 守护者已触发熔断保护，自动流程已停止，请查看执行日志", 8000);
      // 上报总控仲裁：是「彻底中止」还是「降级重试」由总控统一决定，
      // 守护者不再自行暂停 / 唤醒其他模块，避免各 Agent 互相打架。
      void useOrchestratorStore().arbitrate("guardian", reason);
      // 30 秒后自动复位：熔断是防卡死，不是永久瘫痪
      setTimeout(() => {
        this.tripped = false;
        this.errorRepeat = 0;
      }, 30000);
    },
    /** 外部技能包下载前审计（可见回显；真实白名单校验在 Rust 端） */
    auditSkillPack(repo: string) {
      const exts = this.guardian?.triggers?.dangerousExt?.join(" / ") ?? ".exe / .bat / .ps1";
      useLogStore().push(
        "GUARDIAN",
        `🔍 外部技能安全审查：${repo}（只允许 .md / .json，拒绝 ${exts}）`,
      );
    },
    /** 技能包被安全策略拦截 */
    blockedSkillPack(reason: string) {
      useLogStore().push("GUARDIAN", `🛡️ 已拦截外部技能包：${reason}`, "err");
    },
  },
});
