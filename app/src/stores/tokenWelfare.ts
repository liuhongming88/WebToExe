// Token 福利聚合：官方活动清单、真实 HTTP 核实与雷达扫描。
//
// 活动缓存与扫描时间以后端 commands/welfare.rs 为唯一数据源；
// 本文件的 seedCampaigns() 仅用于后端不可用时的浏览器预览和单测。
// 这里不记录领取行为、不推导用户余额；真实领取和到账额度以平台官方控制台为准。
import { defineStore } from "pinia";
import { api, errMsg, type RadarItemDto, type WelfareCampaignDto, type WelfareProbeDto } from "../api/invoke";

/** 一条福利活动的数据形态（与后端 WelfareCampaign 一一对应）。 */
export type WelfareCampaign = WelfareCampaignDto;

/** 离线兜底活动清单，仅在后端命令不可用时使用。 */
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

/** 用户自定义活动仅在本地保存，不写入后端官方活动库。 */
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
    /* 配额满 / 隐私模式：自定义活动不落盘也不影响主流程。 */
  }
}

/** 核实状态的中文短标签。 */
export const PROBE_LABEL: Record<string, { text: string; tone: "ok" | "dead" | "warn" | "bad" }> = {
  live: { text: "活动在线", tone: "ok" },
  ended: { text: "已结束", tone: "dead" },
  unknown: { text: "待确认", tone: "warn" },
  unreachable: { text: "不可达", tone: "bad" },
};

export const useTokenWelfareStore = defineStore("tokenWelfare", {
  state: () => ({
    campaigns: seedCampaigns(),
    customCampaigns: loadCustomCampaigns(),
    /** 上次抓取/核实时间（毫秒）。 */
    lastSync: 0,
    probes: {} as Record<string, WelfareProbeDto>,
    radarAt: 0,
    radarItems: [] as RadarItemDto[],
    radarScanning: false,
    /** 本次雷达新增的活动 id，查看详情后清除标记。 */
    newCampaignIds: [] as string[],
    storePath: "",
    storage: "local" as "json" | "local",
    inited: false,
    syncing: false,
  }),
  getters: {
    allCampaigns(state): WelfareCampaign[] {
      return [...state.campaigns, ...state.customCampaigns];
    },
    probeOf(state) {
      return (id: string): WelfareProbeDto | undefined => state.probes[id];
    },
    liveCount(state): number {
      return Object.values(state.probes).filter((p) => p.status === "live").length;
    },
  },
  actions: {
    /** 启动时加载后端活动库；后端不可用时保留内置预览数据。 */
    async init(): Promise<void> {
      if (this.inited) return;
      this.inited = true;
      try {
        const d = await api.welfareLoad();
        if (!d || !Array.isArray(d.campaigns) || d.campaigns.length === 0) return;
        this.campaigns = d.campaigns;
        this.lastSync = d.lastSync || 0;
        this.storePath = d.storePath || "";
        this.radarAt = d.lastRadar || 0;
        this.storage = "json";
      } catch {
        this.storage = "local";
      }
      // 距上次抓取超过 24 小时，面板首次打开时静默刷新一次。
      const DAY_MS = 86_400_000;
      if (this.storage === "json" && Date.now() - this.lastSync > DAY_MS) {
        void this.sync();
      }
    },
    /** 并发核实全部官方活动页，并刷新真实截止日期缓存。 */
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
    /** 单条重新核实。 */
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
    /** 抓白名单官方页，经本地免费池提取结构化活动；后端固定白名单并节流 300 秒。 */
    async radar(): Promise<{ ok: boolean; msg: string }> {
      if (this.radarScanning) return { ok: false, msg: "雷达扫描中，请稍候…" };
      if (this.storage !== "json") {
        return { ok: false, msg: "浏览器预览模式无法抓取，请在软件内使用" };
      }
      this.radarScanning = true;
      try {
        const r = await api.welfareRadar();
        const prevIds = new Set(this.campaigns.map((c) => c.id));
        if (r.campaigns && r.campaigns.length > 0) {
          this.campaigns = r.campaigns;
        }
        this.newCampaignIds = this.campaigns
          .filter((c) => !prevIds.has(c.id) && c.id.startsWith("radar-"))
          .map((c) => c.id);
        this.radarItems = r.items || [];
        this.radarAt = r.lastRadar || this.radarAt;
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
        const fetched = r.fetched ?? 0;
        const filtered = r.filtered ?? 0;
        if (r.timeout && fetched === 0) {
          return { ok: true, msg: `网络超时，已使用本地数据（${secs}s）` };
        }
        if (fetched > 0) {
          const newN = this.newCampaignIds.length;
          const newTxt = newN > 0 ? ` · 新发现 ${newN} 条活动` : "";
          return {
            ok: true,
            msg: `成功获取 ${fetched} 条新福利，已过滤 ${filtered} 条无效数据${newTxt}（${secs}s）`,
          };
        }
        return {
          ok: true,
          msg: `扫描完成：${okN} 源可读 / ${failN} 失败，免费池暂未识别出结构化福利（${secs}s）。保留现有活动数据`,
        };
      } catch (e) {
        return { ok: false, msg: "雷达扫描失败：" + errMsg(e) };
      } finally {
        this.radarScanning = false;
      }
    },
    /** 兼容旧调用：等价于 sync()。 */
    async refresh(): Promise<void> {
      await this.sync();
    },
    markSeen(id: string) {
      this.newCampaignIds = this.newCampaignIds.filter((x) => x !== id);
    },
    /** 添加一条本地自定义活动，平台名和额度说明必填。 */
    addCustomCampaign(partial: { platform: string; quota: string; desc?: string; emoji?: string }) {
      const platform = String(partial.platform ?? "").trim();
      const quota = String(partial.quota ?? "").trim();
      if (!platform || !quota) return;
      const campaign: WelfareCampaign = {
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
      this.customCampaigns = [campaign, ...this.customCampaigns];
      persistCustomCampaigns(this.customCampaigns);
    },
    removeCustomCampaign(id: string) {
      if (!id.startsWith("custom-")) return;
      this.customCampaigns = this.customCampaigns.filter((c) => c.id !== id);
      persistCustomCampaigns(this.customCampaigns);
    },
  },
});
