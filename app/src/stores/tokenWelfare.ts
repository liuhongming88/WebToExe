// 🎁 Token 福利聚合 + 卡牌养成（V8.0 用户增长功能）
//
// 定位：把「全网免费 Token 福利」做成可收集的卡牌，用每日领取的连续天数驱动
// 卡牌等级进化（白卡 1–6 天 → 蓝卡 7 天 → 金卡 15 天 → 闪卡 30 天），
// 让用户直观感到「这软件在帮我省钱」，提升留存。
//
// 数据来源（V8.0 正式版）：
// - 活动清单 / 领取状态 / 连续天数 **以后端 `commands/welfare.rs` 为唯一数据源**，
//   落盘在 `%APPDATA%/WebToExeLhm/welfare/state.json`（原子写）；
// - 本文件的 `seedCampaigns()` 只是「后端不可用」时的离线兜底（浏览器预览 / 单测环境）；
// - localStorage 保留为第二副本：JSON 落盘失败时至少不丢当日领取状态。
//
// 稳定性约束：纯前端 + 一个独立 JSON 文件，不触碰编译/构建/主脑工具链。
import { defineStore } from "pinia";
import { api, errMsg, type RadarItemDto, type WelfareCampaignDto, type WelfareProbeDto } from "../api/invoke";

const LS_KEY = "webtoexe.token.welfare.v1";

/** 单张福利卡牌的数据形态（与后端 WelfareCampaign 一一对应） */
export type WelfareCampaign = WelfareCampaignDto;

/** 卡牌等级：0 白卡 / 1 蓝卡 / 2 金卡 / 3 闪卡 */
export type CardLevel = 0 | 1 | 2 | 3;

/** 等级阈值（连续领取天数）→ 等级 */
export const LEVEL_THRESHOLDS: Array<{ level: CardLevel; min: number; label: string; short: string }> = [
  { level: 0, min: 1, label: "普通白卡", short: "白卡" },
  { level: 1, min: 7, label: "稀有蓝卡", short: "蓝卡" },
  { level: 2, min: 15, label: "史诗金卡", short: "金卡" },
  { level: 3, min: 30, label: "传说闪卡", short: "闪卡" },
];

/**
 * 离线兜底福利清单 —— 仅在后端命令不可用时使用。
 * 正式数据源是 Rust 侧 `builtin_campaigns()`（含分步代领指引与核实锚点）。
 */
function seedCampaigns(): WelfareCampaign[] {
  return [
    {
      id: "deepseek",
      platform: "DeepSeek 开放平台",
      emoji: "🐋",
      quota: "新用户赠送余额",
      claimUrl: "https://platform.deepseek.com/",
      deadline: "以官方公告为准",
      desc: "DeepSeek 官方 API，推理与代码能力强，单价低。",
      tags: ["官方直连", "代码强"],
      guide: ["登录控制台", "查看赠送余额", "新建 API Key"],
    },
    {
      id: "siliconflow",
      platform: "硅基流动 SiliconFlow",
      emoji: "🌊",
      quota: "新用户赠送额度",
      claimUrl: "https://cloud.siliconflow.cn/",
      deadline: "以官方公告为准",
      desc: "聚合多家开源大模型，OpenAI 兼容接口。",
      tags: ["OpenAI 兼容", "模型多"],
      guide: ["注册并实名", "查看赠送额度", "新建 API 密钥"],
    },
    {
      id: "bailian",
      platform: "阿里云百炼",
      emoji: "☁️",
      quota: "各模型免费额度",
      claimUrl: "https://bailian.console.aliyun.com/",
      deadline: "以官方公告为准",
      desc: "通义千问全系模型免费试用额度。",
      tags: ["按模型领"],
      guide: ["登录阿里云百炼", "模型广场逐个开通", "创建 API-KEY"],
    },
    {
      id: "moonshot",
      platform: "月之暗面 Kimi",
      emoji: "🌙",
      quota: "新用户体验额度",
      claimUrl: "https://platform.moonshot.cn/",
      deadline: "以官方公告为准",
      desc: "长上下文能力强，适合长文档处理。",
      tags: ["长上下文"],
      guide: ["注册账号", "查看赠送余额", "新建 API Key"],
    },
    {
      id: "volcengine",
      platform: "火山方舟",
      emoji: "🌋",
      quota: "每模型免费额度",
      claimUrl: "https://console.volcengine.com/ark",
      deadline: "以官方公告为准",
      desc: "豆包大模型，免费额度充足，响应快。",
      tags: ["低延迟"],
      guide: ["登录火山引擎", "开通管理逐个开通", "创建 API Key"],
    },
    {
      id: "bigmodel",
      platform: "智谱 BigModel",
      emoji: "🧠",
      quota: "Flash 系列免费",
      claimUrl: "https://open.bigmodel.cn/",
      deadline: "以官方公告为准",
      desc: "轻量模型长期免费，中文理解好。",
      tags: ["Flash 免费"],
      guide: ["注册并实名", "查看资源包", "创建 API Key"],
    },
    {
      id: "qianfan",
      platform: "百度千帆",
      emoji: "⛵",
      quota: "ERNIE 系列免费额度",
      claimUrl: "https://qianfan.cloud.baidu.com/",
      deadline: "以官方公告为准",
      desc: "文心一言系列，中文问答稳。",
      tags: ["文心系"],
      guide: ["登录百度智能云", "开通在线服务", "创建 API Key"],
    },
    {
      id: "hunyuan",
      platform: "腾讯混元",
      emoji: "🐧",
      quota: "混元 lite 免费额度",
      claimUrl: "https://cloud.tencent.com/product/hunyuan",
      deadline: "以官方公告为准",
      desc: "混元 lite 长期低价/免费。",
      tags: ["腾讯云"],
      guide: ["登录腾讯云", "开通混元服务", "创建 CAM 密钥"],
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

/** 🎫 用户自定义添加的「领取额度卡片」（仅本地保存，不污染后端福利库） */
const CUSTOM_LS_KEY = "webtoexe.token.welfare.custom.v1";
const CUSTOM_CAP = 50;

function loadCustomCampaigns(): WelfareCampaign[] {
  try {
    const raw = localStorage.getItem(CUSTOM_LS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return (arr as unknown[])
      .filter(
        (c): c is WelfareCampaign =>
          !!c &&
          typeof c === "object" &&
          typeof (c as WelfareCampaign).id === "string" &&
          typeof (c as WelfareCampaign).platform === "string",
      )
      .slice(0, CUSTOM_CAP);
  } catch {
    return [];
  }
}

function persistCustomCampaigns(list: WelfareCampaign[]): void {
  try {
    localStorage.setItem(CUSTOM_LS_KEY, JSON.stringify(list.slice(0, CUSTOM_CAP)));
  } catch {
    /* 配额满 / 隐私模式：自定义卡片不落盘也不影响主流程 */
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

/** 核实状态的中文短标签（UI 角标用） */
export const PROBE_LABEL: Record<string, { text: string; tone: "ok" | "dead" | "warn" | "bad" }> = {
  live: { text: "活动在线", tone: "ok" },
  ended: { text: "已结束", tone: "dead" },
  unknown: { text: "待确认", tone: "warn" },
  unreachable: { text: "不可达", tone: "bad" },
};

export const useTokenWelfareStore = defineStore("tokenWelfare", {
  state: () => {
    const p = loadPersisted();
    return {
      campaigns: seedCampaigns(),
      /** 用户自定义添加的领取额度卡（与内置/雷达卡并列展示，仅本地保存） */
      customCampaigns: loadCustomCampaigns(),
      claimed: p.claimed as Record<string, string>,
      streak: p.streak,
      lastClaimDate: p.lastClaimDate,
      /** 上次抓取/核实时间（毫秒） */
      lastSync: p.lastChecked,
      /** 每张卡的核实结果：id -> probe */
      probes: {} as Record<string, WelfareProbeDto>,
      /** 📡 Token 雷达：上次扫描时间（毫秒；0=从未） */
      radarAt: 0,
      /** 📡 Token 雷达：本次/上次提取到的结构化福利条目 */
      radarItems: [] as RadarItemDto[],
      /** 📡 Token 雷达：正在扫描中 */
      radarScanning: false,
      /** ✨ 本次雷达新发现的卡牌 id（用于「✨ 新发现」角标 + 翻转入库动效，点开后清除） */
      newCardIds: [] as string[],
      /** 后端 JSON 库路径（空=未连上后端） */
      storePath: "",
      /** 数据落在哪：json=后端落盘 / local=浏览器预览（仅 localStorage） */
      storage: "local" as "json" | "local",
      /** 是否已尝试过后端加载（避免重复 init） */
      inited: false,
      /** 正在抓取福利源 */
      syncing: false,
      /** Demo 用：临时覆盖连续天数（<0 表示不覆盖，用真实值），方便一眼看全四级卡面 */
      demoStreak: -1,
    };
  },
  getters: {
    /** 全部可展示卡牌 = 内置/雷达卡 + 用户自定义卡 */
    allCampaigns(state): WelfareCampaign[] {
      return [...state.campaigns, ...state.customCampaigns];
    },
    /** 已领取（点亮）卡牌数 */
    claimedCount(state): number {
      return this.allCampaigns.filter((c) => !!state.claimed[c.id]).length;
    },
    totalCount(state): number {
      return state.campaigns.length + state.customCampaigns.length;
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
    /** 某张卡今天是否已领取（跨天自动重置：每天可以重新领） */
    isClaimed(state) {
      return (id: string): boolean => state.claimed[id] === todayStr();
    },
    /** 某张卡当前应显示的等级（今天已领过 → 跟随全局等级；未领 → 0） */
    cardLevel(state) {
      return (id: string): CardLevel => (state.claimed[id] === todayStr() ? this.level : 0);
    },
    /** 某张卡的核实结果（没核实过返回 undefined） */
    probeOf(state) {
      return (id: string): WelfareProbeDto | undefined => state.probes[id];
    },
    /** 在线活动数（核实结果为 live 的条数） */
    liveCount(state): number {
      return Object.values(state.probes).filter((p) => p.status === "live").length;
    },
  },
  actions: {
    /** 仅写 localStorage 副本（后端落盘失败时的保命兜底） */
    persistLocal() {
      try {
        const data: Persisted = {
          claimed: this.claimed,
          streak: this.streak,
          lastClaimDate: this.lastClaimDate,
          lastChecked: this.lastSync,
        };
        localStorage.setItem(LS_KEY, JSON.stringify(data));
      } catch {
        /* 持久化失败仅影响下次启动，不影响本次交互 */
      }
    },
    /** 落盘：localStorage 即时写 + 后端 JSON 异步写（不阻塞 UI） */
    persist() {
      this.persistLocal();
      if (this.storage !== "json") return;
      void api
        .welfareSave(this.claimed, this.streak, this.lastClaimDate)
        .then((r) => {
          if (r?.path) this.storePath = r.path;
        })
        .catch(() => {
          /* 落盘失败不影响交互；下次 claim 会重试 */
        });
    },
    /**
     * 启动初始化：从后端 JSON 库加载（首次运行则后端返回内置清单）。
     * 后端不可用（浏览器预览 / 非 Tauri 环境）→ 保持 seed + localStorage。
     */
    async init(): Promise<void> {
      if (this.inited) return;
      this.inited = true;
      try {
        const d = await api.welfareLoad();
        if (!d || !Array.isArray(d.campaigns) || d.campaigns.length === 0) return;
        this.campaigns = d.campaigns;
        // 后端有记录则以后端为准；后端为空而本地有记录（首次升级）则把本地推上去
        const backendHasState = !!d.lastClaimDate || Object.keys(d.claimed || {}).length > 0;
        if (backendHasState) {
          this.claimed = d.claimed || {};
          this.streak = d.streak || 0;
          this.lastClaimDate = d.lastClaimDate || "";
        }
        this.lastSync = d.lastSync || this.lastSync;
        this.storePath = d.storePath || "";
        // 📡 Token 雷达：读取上次扫描时间（卡牌页展示「上次雷达扫描于…」）
        this.radarAt = d.lastRadar || 0;
        this.storage = "json";
        if (!backendHasState && (Object.keys(this.claimed).length > 0 || this.lastClaimDate)) {
          this.persist(); // 首次升级：把 localStorage 里的旧战绩迁移到 JSON 库
        } else {
          this.persistLocal();
        }
      } catch {
        this.storage = "local";
      }
      // 距上次抓取超过 24 小时：面板首次打开时静默刷新一次（不弹 toast，不阻塞 UI）
      const DAY_MS = 86_400_000;
      if (this.storage === "json" && Date.now() - this.lastSync > DAY_MS) {
        void this.sync();
      }
    },
    /**
     * 领取一张卡：点亮卡面并推进连续天数。
     * V8.2：走后端 welfare_claim 原子命令（独占读写 store，落 claims.json 供联邦聚合）。
     * 后端不可用时（浏览器预览）降级为 localStorage 本地逻辑。
     * @returns already=true 表示这张卡已领过（重复点击不重复计数）
     */
    async claim(id: string): Promise<{ ok: boolean; already: boolean }> {
      // 后端可用（Tauri 环境）→ 走原子命令
      if (this.storage === "json") {
        try {
          const r = await api.welfareClaim(id);
          if (r.ok) {
            this.claimed = { ...this.claimed, [id]: new Date().toISOString().slice(0, 10) };
            this.streak = r.streak;
            this.lastClaimDate = r.lastClaimDate;
            this.persistLocal();
            return { ok: true, already: r.already };
          }
        } catch {
          // 后端临时不可用 → 降级到本地逻辑（跟下面浏览器预览同路径）
        }
      }
      // 降级路径：localStorage 本地逻辑（浏览器预览 / 后端不可用）
      const today = todayStr();
      const yest = dateBack(1);
      const alreadyToday = this.lastClaimDate === today;
      const alreadyCard = !!this.claimed[id];
      if (!alreadyToday) {
        this.streak = this.lastClaimDate === yest ? Math.max(1, this.streak + 1) : 1;
        this.lastClaimDate = today;
      }
      this.claimed = { ...this.claimed, [id]: today };
      this.persist();
      return { ok: true, already: alreadyCard };
    },
    /**
     * 抓取福利源 + 全量核实（真实 HTTP）：并发探测各平台活动页，
     * 判定 live/ended/unknown/unreachable，抓到截止日则刷新卡面。
     */
    async sync(): Promise<{ ok: boolean; msg: string }> {
      if (this.syncing) return { ok: false, msg: "正在抓取中，请稍候…" };
      if (this.storage !== "json") {
        return { ok: false, msg: "浏览器预览模式无法抓取，请在软件内使用" };
      }
      this.syncing = true;
      try {
        const r = await api.welfareSync();
        this.campaigns = r.campaigns;
        const map: Record<string, WelfareProbeDto> = {};
        for (const p of r.results) map[p.id] = p;
        this.probes = map;
        this.lastSync = r.lastSync;
        this.persistLocal();
        const secs = (r.elapsedMs / 1000).toFixed(1);
        return {
          ok: true,
          msg: `已核实 ${r.checked} 家：在线 ${r.live} / 已结束 ${r.ended} / 待确认 ${r.unknown} / 不可达 ${r.unreachable}（${secs}s）`,
        };
      } catch (e) {
        return { ok: false, msg: "抓取失败：" + errMsg(e) };
      } finally {
        this.syncing = false;
      }
    },
    /** 单条重新核实 */
    async verify(id: string): Promise<{ ok: boolean; msg: string }> {
      if (this.storage !== "json") return { ok: false, msg: "浏览器预览模式无法核实" };
      try {
        const p = await api.welfareVerify(id);
        this.probes = { ...this.probes, [id]: p };
        const label = PROBE_LABEL[p.status]?.text ?? p.status;
        const extra = p.matched ? `（命中「${p.matched}」）` : "";
        return { ok: true, msg: `${label}${extra} · HTTP ${p.http || "-"} · ${p.latencyMs}ms` };
      } catch (e) {
        return { ok: false, msg: "核实失败：" + errMsg(e) };
      }
    },
    /**
     * 📡 Token 雷达扫描（V8.1 隐藏彩蛋）：抓白名单厂商官方页 → 本地免费池 LLM 提取 JSON
     * → 落盘 free_tokens.json → 合并回卡牌列表。安全红线：不抓 AIHOT（后端白名单硬编码）；
     * 节流 300s（后端 rate_limited 时给出剩余秒数）。
     */
    async radar(): Promise<{ ok: boolean; msg: string }> {
      if (this.radarScanning) return { ok: false, msg: "雷达扫描中，请稍候…" };
      if (this.storage !== "json") {
        return { ok: false, msg: "浏览器预览模式无法抓取，请在软件内使用" };
      }
      this.radarScanning = true;
      try {
        const r = await api.welfareRadar();
        // 合并回卡牌列表（内置为基底 + 雷达覆盖/追加；雷达 0 条时保持内置数据不空白）
        const prevIds = new Set(this.campaigns.map((c) => c.id));
        if (r.campaigns && r.campaigns.length > 0) {
          this.campaigns = r.campaigns;
        }
        // ✨ 开盲盒：对比扫描前后，找出「之前不存在、这次凭空多出来」的雷达卡
        this.newCardIds = this.campaigns
          .filter((c) => !prevIds.has(c.id) && c.id.startsWith("radar-"))
          .map((c) => c.id);
        this.radarItems = r.items || [];
        this.radarAt = r.lastRadar || this.radarAt;
        this.persistLocal();
        const secs = (r.elapsedMs / 1000).toFixed(1);
        if (r.rateLimited) {
          return {
            ok: false,
            msg: `雷达节流中：请 ${Math.max(1, Math.round(r.retryAfterSecs))} 秒后再扫（${secs}s）`,
          };
        }
        if (!r.ok) return { ok: false, msg: "雷达扫描未完成，请查看各源状态" };
        const okN = (r.sources || []).filter((s) => s.ok).length;
        const failN = (r.sources || []).length - okN;
        // 刘总验收指标：fetched（成功 X 条）/ filtered（已过滤 Y 条无效数据）/ timeout
        const fetched = r.fetched ?? 0;
        const filtered = r.filtered ?? 0;
        if (r.timeout && fetched === 0) {
          return { ok: true, msg: `🌐 网络超时，已使用本地数据（${secs}s）` };
        }
        if (fetched > 0) {
          const newN = this.newCardIds.length;
          const newTxt = newN > 0 ? ` · ✨ 新发现 ${newN} 张卡牌！` : "";
          return {
            ok: true,
            msg: `✅ 成功获取 ${fetched} 条新福利，已过滤 ${filtered} 条无效数据${newTxt}（${secs}s）`,
          };
        }
        return {
          ok: true,
          msg: `📡 扫描完成：${okN} 源可读 / ${failN} 失败，免费池暂未识别出结构化福利（${secs}s）。卡牌保留内置数据`,
        };
      } catch (e) {
        return { ok: false, msg: "雷达扫描失败：" + errMsg(e) };
      } finally {
        this.radarScanning = false;
      }
    },
    /** 兼容旧调用：等价于 sync() */
    async refresh(): Promise<void> {
      await this.sync();
    },
    /** ✨ 点开新卡后清除「新发现」角标 */
    markSeen(id: string) {
      this.newCardIds = this.newCardIds.filter((x) => x !== id);
    },
    /** Demo：模拟连续天数（预览白/蓝/金/闪四级卡面），传 -1 恢复正常 */
    setDemoStreak(n: number) {
      this.demoStreak = n;
    },
    /** Demo：清空领取记录与连续天数（方便反复演示；同时写回后端库） */
    resetAll() {
      this.claimed = {};
      this.streak = 0;
      this.lastClaimDate = "";
      this.demoStreak = -1;
      this.persist();
    },
    /**
     * 🎫 自定义添加一张「领取额度卡片」（平台名 + 额度说明必填）。
     * 只写本地、不污染后端福利库；删掉后可随时重新添加。
     */
    addCustomCampaign(partial: { platform: string; quota: string; desc?: string; emoji?: string }) {
      const platform = String(partial.platform ?? "").trim();
      const quota = String(partial.quota ?? "").trim();
      if (!platform || !quota) return;
      const card: WelfareCampaign = {
        id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        platform,
        emoji: String(partial.emoji ?? "").trim() || "🎫",
        quota,
        claimUrl: "",
        deadline: "自定义",
        desc: String(partial.desc ?? "").trim() || `${platform} 自定义额度`,
        tags: ["自定义"],
        guide: [],
      };
      this.customCampaigns = [card, ...this.customCampaigns];
      persistCustomCampaigns(this.customCampaigns);
    },
    /** 🎫 删除一张自定义卡片 */
    removeCustomCampaign(id: string) {
      if (!id.startsWith("custom-")) return;
      this.customCampaigns = this.customCampaigns.filter((c) => c.id !== id);
      persistCustomCampaigns(this.customCampaigns);
    },
  },
});
