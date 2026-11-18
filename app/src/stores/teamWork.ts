// 并行派活（V8.3 · 团队面板从「只读名册」升级为「能派活」）
//
// 现状与取舍（必须写明，别把串行说成并行）：
//   - 执行仍走 taskQueue 的串行队列：一次只跑一条，这是有意的，避免并发打爆网关/编译器；
//   - 本 store 解决的是另一件事：**同一件活不要派给两个人**。多员工同时在岗时，
//     没有认领表就会出现「两个员工都说这活归我」，最后改同一个文件、发两条矛盾结论；
//   - 认领带 TTL，员工卡死/掉线后活会自动释放，不会把任务永久锁死。
//
// 底层复用 utils/claims 的纯函数（已单测），这里只负责持久化与对外 API。

import { defineStore } from "pinia";
import {
  claimTask,
  pruneClaims,
  releaseClaim,
  renewClaim,
  claimsOf,
  type Claim,
} from "../utils/claims";

const KEY = "__wte_team_work";

interface Persisted {
  claims: Claim[];
  /** taskId → 任务原话 */
  texts: Record<string, string>;
  /** 累计冲突（派活时发现已被他人持有）次数，用于判断「任务切分是否不合理」 */
  collisions: number;
}

function read(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { claims: [], texts: {}, collisions: 0 };
    const p = JSON.parse(raw) as Partial<Persisted>;
    return {
      claims: Array.isArray(p.claims) ? p.claims : [],
      texts: p.texts && typeof p.texts === "object" ? (p.texts as Record<string, string>) : {},
      collisions: Number(p.collisions) || 0,
    };
  } catch {
    return { claims: [], texts: {}, collisions: 0 };
  }
}

export interface AssignResult {
  ok: boolean;
  /** 冲突时：当前持有人 */
  holder?: string;
  reason?: string;
}

export const useTeamWorkStore = defineStore("teamWork", {
  state: () => read(),
  getters: {
    /** 当前有效的认领（自动剔除过期） */
    active: (s) => pruneClaims(s.claims),
    /** 任务文本 */
    textOf: (s) => (taskId: string) => s.texts[taskId] ?? "",
    /** 某员工手上的活 */
    of: (s) => (agent: string) => claimsOf(s.claims, agent),
    /** 按员工分组的在办清单（面板直接渲染） */
    board(): Array<{ agent: string; items: Array<{ taskId: string; text: string; leftMs: number }> }> {
      const now = Date.now();
      const map = new Map<string, Array<{ taskId: string; text: string; leftMs: number }>>();
      for (const c of pruneClaims(this.claims, now)) {
        const arr = map.get(c.agentId) ?? [];
        arr.push({
          taskId: c.taskId,
          text: this.texts[c.taskId] ?? "",
          leftMs: Math.max(0, c.at + c.ttlMs - now),
        });
        map.set(c.agentId, arr);
      }
      return [...map.entries()]
        .map(([agent, items]) => ({ agent, items }))
        .sort((a, b) => a.agent.localeCompare(b.agent));
    },
  },
  actions: {
    persist() {
      try {
        const payload: Persisted = {
          claims: this.claims,
          texts: this.texts,
          collisions: this.collisions,
        };
        localStorage.setItem(KEY, JSON.stringify(payload));
      } catch {
        /* 持久化失败不影响会话 */
      }
    },

    /** 派活：成功则认领，失败说明「这活已被谁拿走」 */
    assign(agent: string, taskId: string, text: string): AssignResult {
      const tid = (taskId || "").trim();
      const aid = (agent || "").trim();
      if (!tid || !aid) return { ok: false, reason: "任务 id 或员工为空" };
      const r = claimTask(this.claims, tid, aid);
      if (!r.ok) {
        if (r.reason === "held_by_other") {
          this.collisions += 1;
          this.persist();
          const until = r.until ? new Date(r.until).toLocaleTimeString() : "";
          return { ok: false, holder: r.holder, reason: `这活已由「${r.holder}」负责${until ? `（至 ${until}）` : ""}，请不要重复派单` };
        }
        return { ok: false, reason: "任务 id 或员工为空" };
      }
      this.claims = r.claims;
      if (text && text.trim()) this.texts[tid] = text.trim().slice(0, 400);
      this.persist();
      return { ok: true };
    },

    /** 释放（本人或 force） */
    release(taskId: string, agent: string, force = false): boolean {
      const r = releaseClaim(this.claims, taskId, agent, { force });
      if (!r.ok) return false;
      this.claims = r.claims;
      this.persist();
      return true;
    },

    /** 续期（持有人点「还在做」） */
    renew(taskId: string, agent: string): boolean {
      const r = renewClaim(this.claims, taskId, agent);
      this.claims = r.claims;
      this.persist();
      return r.ok;
    },

    /** 清理过期认领（面板打开时调一次） */
    prune(): number {
      const before = this.claims.length;
      this.claims = pruneClaims(this.claims);
      if (this.claims.length !== before) this.persist();
      return before - this.claims.length;
    },

    /** 任务完成：释放并保留文本，便于历史查看 */
    complete(taskId: string, agent: string): boolean {
      return this.release(taskId, agent);
    },

    reset() {
      this.claims = [];
      this.texts = {};
      this.collisions = 0;
      this.persist();
    },
  },
});
