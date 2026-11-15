// 🎁 Token 福利聚合 + 卡牌养成（V8.0 用户增长功能，Demo 版）
//
// 定位：把「全网免费 Token 福利」做成可收集的卡牌，用每日领取的连续天数驱动
// 卡牌等级进化（白卡 1–6 天 → 蓝卡 7 天 → 金卡 15 天 → 闪卡 30 天），
// 让用户直观感到「这软件在帮我省钱」，提升留存。
//
// 稳定性约束：本 Demo 纯前端实现——福利清单为内置种子数据（模拟「福利聚合任务」的
// 产出），领取状态与连续天数落 localStorage；不触碰 V8.0 编译/构建主线。
// 后续可无缝接入后端 RPA 聚合（web_to_plugin）+ 本地 SQLite：把 seedCampaigns()
// 换成 `await api.fetchWelfare()`、把 persist() 换成落盘即可，UI 与卡牌逻辑保持不变。
import { defineStore } from "pinia";

const LS_KEY = "webtoexe.token.welfare.v1";

/** 单张福利卡牌的数据形态（对应后端聚合产出的字段） */
export interface WelfareCampaign {
  /** 稳定 id（领取状态以它为键） */
  id: string;
  /** 平台名，如「DeepSeek 深度求索」 */
  platform: string;
  /** 卡面 emoji（无需外链 logo，纯离线可渲染） */
  emoji: string;
  /** 额度文案，如「500 万 tokens」「¥50 体验金」 */
  quota: string;
  /** 领取 / 活动页链接 */
  claimUrl: string;
  /** 截止日期文案，如「长期有效」「2026-12-31」 */
  deadline: string;
  /** 一句话说明 */
  desc: string;
  /** 标签，如「限新用户」「需实名」 */
  tags: string[];
}

/** 卡牌等级：0 白卡 / 1 蓝卡 / 2 金卡 / 3 闪卡 */
export type CardLevel = 0 | 1 | 2 | 3;

/** 等级阈值（连续领取天数）→ 等级 */
export const LEVEL_THRESHOLDS: Array<{ level: CardLevel; min: number; label: string; short: string }> = [
  { level: 0, min: 1, label: "普通白卡", short: "白卡" },
  { level: 1, min: 7, label: "稀有蓝卡", short: "蓝卡" },
  { level: 2, min: 15, label: "史诗金卡", short: "金卡" },
  { level: 3, min: 30, label: "传说闪卡", short: "闪卡" },
];

/** 内置种子福利数据（Demo：真实上线由聚合任务每日刷新） */
function seedCampaigns(): WelfareCampaign[] {
  return [
    {
      id: "deepseek",
      platform: "DeepSeek 深度求索",
      emoji: "🐋",
      quota: "500 万 tokens 体验额度",
      claimUrl: "https://platform.deepseek.com/",
      deadline: "长期有效",
      desc: "新用户注册即赠体验额度，deepseek-chat / reasoner 通用，接口完全兼容 OpenAI。",
      tags: ["限新用户"],
    },
    {
      id: "siliconflow",
      platform: "硅基流动 SiliconFlow",
      emoji: "🧪",
      quota: "2000 万 tokens（部分模型）",
      claimUrl: "https://cloud.siliconflow.cn/",
      deadline: "长期有效",
      desc: "聚合多家开源大模型，注册赠送额度，Qwen / DeepSeek / DeepSeek 等可直接调用。",
      tags: ["限新用户", "含免费模型"],
    },
    {
      id: "bailian",
      platform: "阿里百炼 Bailian",
      emoji: "☁️",
      quota: "各模型 100 万 tokens",
      claimUrl: "https://bailian.console.aliyun.com/",
      deadline: "长期有效",
      desc: "通义千问全系模型免费试用额度，企业级 SLA，适合稳定生产接入。",
      tags: ["需实名"],
    },
    {
      id: "moonshot",
      platform: "月之暗面 Kimi",
      emoji: "🌙",
      quota: "¥15 体验金",
      claimUrl: "https://platform.moonshot.cn/",
      deadline: "长期有效",
      desc: "Kimi 开放平台新用户体验金，长上下文能力强，适合长文档处理。",
      tags: ["限新用户"],
    },
    {
      id: "volcengine",
      platform: "火山方舟 · 豆包",
      emoji: "🌋",
      quota: "每模型 50 万 tokens",
      claimUrl: "https://console.volcengine.com/ark",
      deadline: "长期有效",
      desc: "字节跳动豆包大模型，免费额度充足，响应速度快，适合日常对话与写作。",
      tags: ["需实名"],
    },
    {
      id: "bigmodel",
      platform: "深度求索 BigModel DeepSeek",
      emoji: "🧠",
      quota: "2000 万 tokens",
      claimUrl: "https://open.bigmodel.cn/",
      deadline: "长期有效",
      desc: "DeepSeek 系列新用户赠送额度，中文理解强，支持工具调用与多模态。",
      tags: ["限新用户"],
    },
    {
      id: "qianfan",
      platform: "百度千帆",
      emoji: "⛵",
      quota: "ERNIE 系列免费额度",
      claimUrl: "https://console.bce.baidu.com/qianfan/",
      deadline: "长期有效",
      desc: "文心一言 ERNIE 全系模型免费试用，中文语料丰富，适合本土化场景。",
      tags: ["需实名"],
    },
    {
      id: "hunyuan",
      platform: "腾讯混元 Hunyuan",
      emoji: "🐧",
      quota: "新用户资源包",
      claimUrl: "https://cloud.tencent.com/product/hunyuan",
      deadline: "长期有效",
      desc: "腾讯混元大模型新用户资源包，与腾讯云生态打通，适合企业集成。",
      tags: ["需实名"],
    },
  ];
}

/** 本地日期 YYYY-MM-DD（用本地时区，避免 UTC 跨天误判连续打卡） */
function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 指定日期往前推 n 天的 YYYY-MM-DD */
function dateBack(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface Persisted {
  claimed: Record<string, string>;
  streak: number;
  lastClaimDate: string;
  lastChecked: number;
}

function loadPersisted(): Persisted {
  const empty: Persisted = { claimed: {}, streak: 0, lastClaimDate: "", lastChecked: 0 };
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return empty;
    const obj = JSON.parse(raw) as Partial<Persisted>;
    return {
      claimed: obj.claimed && typeof obj.claimed === "object" ? obj.claimed : {},
      streak: Number.isFinite(obj.streak) ? Number(obj.streak) : 0,
      lastClaimDate: typeof obj.lastClaimDate === "string" ? obj.lastClaimDate : "",
      lastChecked: Number.isFinite(obj.lastChecked) ? Number(obj.lastChecked) : 0,
    };
  } catch {
    return empty;
  }
}

/** 连续天数 → 卡牌等级（0 天按白卡处理） */
function levelOf(streak: number): CardLevel {
  if (streak >= 30) return 3;
  if (streak >= 15) return 2;
  if (streak >= 7) return 1;
  return 0;
}

/** 距离下一等级还差几天（已满级返回 null） */
function daysToNext(streak: number): { next: number | null; days: number; label: string } {
  const order = [7, 15, 30];
  for (const t of order) {
    if (streak < t) return { next: t, days: t - streak, label: levelLabelOf(t) };
  }
  return { next: null, days: 0, label: "" };
}

function levelLabelOf(streak: number): string {
  const lv = levelOf(streak);
  return LEVEL_THRESHOLDS[lv].label;
}

export const useTokenWelfareStore = defineStore("tokenWelfare", {
  state: () => {
    const p = loadPersisted();
    return {
      campaigns: seedCampaigns(),
      claimed: p.claimed as Record<string, string>,
      streak: p.streak,
      lastClaimDate: p.lastClaimDate,
      lastChecked: p.lastChecked,
      /** 是否正在「刷新福利源」（Demo：模拟聚合任务拉取） */
      refreshing: false,
      /** Demo 用：临时覆盖连续天数（<0 表示不覆盖，用真实值），方便一眼看全四级卡面 */
      demoStreak: -1,
    };
  },
  getters: {
    /** 已领取（点亮）卡牌数 */
    claimedCount(state): number {
      return state.campaigns.filter((c) => !!state.claimed[c.id]).length;
    },
    totalCount(state): number {
      return state.campaigns.length;
    },
    /** 有效连续天数：断签（上次领取早于昨天）则归零 */
    effectiveStreak(state): number {
      if (state.demoStreak >= 0) return state.demoStreak;
      const today = todayStr();
      const yest = dateBack(1);
      if (state.lastClaimDate === today || state.lastClaimDate === yest) return state.streak;
      return 0;
    },
    /** 今日是否已至少领过一张（决定顶栏提示） */
    claimedToday(state): boolean {
      return state.lastClaimDate === todayStr();
    },
    level(): CardLevel {
      return levelOf(this.effectiveStreak);
    },
    /** 当前等级中文名，如「稀有蓝卡」 */
    levelLabel(): string {
      return LEVEL_THRESHOLDS[this.level].label;
    },
    /** 当前等级短名，如「蓝卡」 */
    levelShort(): string {
      return LEVEL_THRESHOLDS[this.level].short;
    },
    /** 距离下一级 */
    nextLevel(): { next: number | null; days: number; label: string } {
      return daysToNext(this.effectiveStreak);
    },
    /** 进度百分比（当前等级区间内的完成度，用于顶部进度条） */
    progressPct(): number {
      const s = this.effectiveStreak;
      const order = [1, 7, 15, 30];
      // 找到当前所在区间 [lo, hi)
      if (s >= 30) return 100;
      let lo = 1;
      let hi = 7;
      for (let i = 0; i < order.length; i++) {
        if (s < order[i]) {
          hi = order[i];
          lo = i === 0 ? 0 : order[i - 1];
          break;
        }
      }
      if (hi <= lo) return 100;
      return Math.max(0, Math.min(100, Math.round(((s - lo) / (hi - lo)) * 100)));
    },
    /** 某张卡是否已领取 */
    isClaimed(state) {
      return (id: string): boolean => !!state.claimed[id];
    },
    /** 某张卡当前应显示的等级（已领取 → 跟随全局等级；未领取 → 0） */
    cardLevel(state) {
      return (id: string): CardLevel => (state.claimed[id] ? this.level : 0);
    },
  },
  actions: {
    persist() {
      try {
        const data: Persisted = {
          claimed: this.claimed,
          streak: this.streak,
          lastClaimDate: this.lastClaimDate,
          lastChecked: this.lastChecked,
        };
        localStorage.setItem(LS_KEY, JSON.stringify(data));
      } catch {
        /* 持久化失败仅影响下次启动，不影响本次交互 */
      }
    },
    /**
     * 领取一张卡：点亮卡面并推进连续天数。
     * 连续天数规则（每天只计一次）：上次领取=昨天 → +1；=今天 → 不变；更早/从未 → 归 1。
     * @returns already=true 表示今天已经领过这张（重复点击不重复计数）
     */
    claim(id: string): { ok: boolean; already: boolean } {
      const today = todayStr();
      const yest = dateBack(1);
      const alreadyToday = this.lastClaimDate === today;
      const alreadyCard = !!this.claimed[id];
      // 点亮这张卡（当日首次领取才推进连续天数）
      if (!alreadyToday) {
        if (this.lastClaimDate === yest) this.streak = Math.max(1, this.streak + 1);
        else this.streak = 1;
        this.lastClaimDate = today;
      } else if (!this.claimed[id]) {
        // 今天已领过别的卡，这张也点亮，但连续天数不再增加
        this.streak = Math.max(1, this.streak);
      }
      this.claimed = { ...this.claimed, [id]: today };
      this.persist();
      return { ok: true, already: alreadyCard };
    },
    /** 刷新福利源（Demo：模拟聚合任务拉取，更新 lastChecked 并保留领取状态） */
    async refresh(): Promise<void> {
      if (this.refreshing) return;
      this.refreshing = true;
      try {
        // 真实上线：const list = await api.fetchWelfare(); this.campaigns = list;
        await new Promise((r) => setTimeout(r, 650));
        // 保留本地领取状态；仅把清单重置为最新种子（模拟「聚合任务」的每日产出）
        this.campaigns = seedCampaigns();
        this.lastChecked = Date.now();
        this.persist();
      } finally {
        this.refreshing = false;
      }
    },
    /** Demo：模拟连续天数（预览白/蓝/金/闪四级卡面），传 -1 恢复正常 */
    setDemoStreak(n: number) {
      this.demoStreak = n;
    },
    /** Demo：清空领取记录与连续天数（方便反复演示） */
    resetAll() {
      this.claimed = {};
      this.streak = 0;
      this.lastClaimDate = "";
      this.demoStreak = -1;
      this.persist();
    },
  },
});
