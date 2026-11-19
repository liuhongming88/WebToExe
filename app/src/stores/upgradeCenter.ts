// 能力升级中心：把「用户常用任务 → 已装能力 → 上游更新」串成一条可控升级链路。
//
// 产品约定（刘总定稿）：
//   1. 自动巡检只针对常用任务域，且在已安装范围内找更新——绝不随机搜技能/插件；
//   2. 发现更新只弹升级卡，用户点【升级】才下载安装；点【忽略】后该版本不再提示；
//   3. 启动后延迟一次 + 距上次检查 >24h 才自动跑；用户可随时手动刷新；
//   4. 离线 / 限流 / 失败全部静默降级，不打断用户。
import { defineStore } from "pinia";
import { api, errMsg, type UpgradeCandidate } from "../api/invoke";
import { usePluginStore } from "./pluginStore";
import { useSkillsStore } from "./skills";
import { useTaskProfileStore } from "./taskProfile";
import { useToastStore } from "./toast";

const KEY = "__wte_upgrade_center";
/** 自动巡检节流：24 小时内不重复跑 */
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface Persisted {
  lastCheckAt: number;
  /** `${kind}:${id}` → 已忽略的版本签名（新版本出现时签名变化，会重新提示） */
  ignored: Record<string, string>;
}

function readPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { lastCheckAt: 0, ignored: {} };
    const p = JSON.parse(raw) as Partial<Persisted>;
    const ignored: Record<string, string> = {};
    if (p.ignored && typeof p.ignored === "object") {
      for (const [k, v] of Object.entries(p.ignored)) {
        if (typeof v === "string") ignored[k] = v;
      }
    }
    return { lastCheckAt: Math.max(0, Number(p.lastCheckAt) || 0), ignored };
  } catch {
    return { lastCheckAt: 0, ignored: {} };
  }
}

/** 候选唯一键 */
export function candidateKey(c: Pick<UpgradeCandidate, "kind" | "id">): string {
  return `${c.kind}:${c.id}`;
}

/** 版本签名：latestVersion 有值用版本，否则退回原因（内容更新） */
export function candidateSignature(c: Pick<UpgradeCandidate, "latestVersion" | "reason">): string {
  return c.latestVersion ? `v:${c.latestVersion}` : `r:${c.reason}`;
}

export const useUpgradeCenterStore = defineStore("upgradeCenter", {
  state: () => {
    const p = readPersisted();
    return {
      candidates: [] as UpgradeCandidate[],
      checking: false,
      upgradingKey: "",
      error: "",
      lastCheckAt: p.lastCheckAt,
      ignored: p.ignored,
      /** 最近一次检查用的域名（面板文案） */
      checkedDomains: [] as string[],
    };
  },
  getters: {
    /** 未被忽略的候选（忽略只对「同一版本」生效） */
    visible: (s): UpgradeCandidate[] =>
      s.candidates.filter((c) => s.ignored[candidateKey(c)] !== candidateSignature(c)),
    count(): number {
      return this.visible.length;
    },
    /** 常用任务域的人话摘要（无画像时为空） */
    scopeLabel(): string {
      return useTaskProfileStore().summary;
    },
  },
  actions: {
    persist() {
      try {
        localStorage.setItem(
          KEY,
          JSON.stringify({ lastCheckAt: this.lastCheckAt, ignored: this.ignored }),
        );
      } catch {
        /* 存储不可用时只影响记忆，不影响本次会话 */
      }
    },

    /**
     * 巡检更新。
     * @param domains 常用任务域；空数组 = 手动全量检查
     * @param force true = 忽略 24h 节流（手动按钮）
     */
    async check(domains: string[], force = false): Promise<void> {
      if (this.checking) return;
      if (!force && Date.now() - this.lastCheckAt < CHECK_INTERVAL_MS) return;
      // 自动模式（非手动）没有任务画像时不做任何事：宁可不提示，也不乱搜。
      if (!force && domains.length === 0) return;

      this.checking = true;
      this.error = "";
      this.checkedDomains = domains.slice();
      try {
        this.candidates = await api.checkInstalledUpdates(domains);
        this.lastCheckAt = Date.now();
        this.persist();
      } catch (e) {
        // 离线 / 限流 / 后端未就绪：静默失败，不弹红字打扰
        this.error = errMsg(e);
      } finally {
        this.checking = false;
      }
    },

    /** 启动后延迟调用：只有存在常用任务画像且超过 24h 才真正巡检 */
    async autoCheck(): Promise<void> {
      const profile = useTaskProfileStore();
      const domains = profile.topDomains(3).map((d) => d.domain as string);
      if (!domains.length) return;
      await this.check(domains, false);
    },

    /** 扩展中心手动「检查更新」：全量（含域名未知的已装项） */
    async manualCheck(): Promise<void> {
      await this.check([], true);
    },

    /** 用户确认升级：成功移除候选并刷新插件/技能列表 */
    async upgrade(c: UpgradeCandidate): Promise<boolean> {
      const key = candidateKey(c);
      if (this.upgradingKey) return false;
      this.upgradingKey = key;
      const toast = useToastStore();
      try {
        const r = await api.upgradeInstalled(c.kind, c.id);
        this.candidates = this.candidates.filter((x) => candidateKey(x) !== key);
        if (c.kind === "plugin") await usePluginStore().fetchPlugins();
        else await useSkillsStore().refresh();
        toast.push(
          r.version
            ? `✓ 「${r.name}」已升级到 ${r.version}`
            : `✓ 「${r.name}」已升级到最新版`,
          5000,
        );
        return true;
      } catch (e) {
        toast.push(`升级失败：${errMsg(e)}`, 6000);
        return false;
      } finally {
        this.upgradingKey = "";
      }
    },

    /** 用户点【忽略】：同一版本不再提示（新版本会重新提示） */
    ignore(c: UpgradeCandidate): void {
      this.ignored[candidateKey(c)] = candidateSignature(c);
      this.persist();
    },

    /** 清空忽略记录（调试 / 用户反悔） */
    clearIgnored(): void {
      this.ignored = {};
      this.persist();
    },
  },
});
