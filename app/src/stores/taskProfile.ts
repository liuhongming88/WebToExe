// 常用任务画像：能力升级 / 推荐安装的**唯一依据**。
//
// 产品红线（刘总定稿）：
//   - 只统计用户真实提交并进入需求分析的任务，绝不用「随机搜索」推断用户需要什么；
//   - 能力升级只发生在「已安装 + 与常用任务域匹配」的范围内；
//   - 推荐安装只从官方精选榜单里挑与常用任务域匹配的项，不做无目的 GitHub 泛搜。
//
// 数据流：requirement.analyze() 完成一次需求理解 → record() 记一条域统计；
//         toolLoop 识别到真实能力缺口 → recordGap()；扩展中心据此渲染升级/推荐面板。
import { defineStore } from "pinia";

const KEY = "__wte_task_profile";
/** 统计窗口：30 天没碰过的域不再算「常用任务」 */
const WINDOW_DAYS = 30;
/** 同一句需求 5 分钟内重复分析（澄清/改语言会多次 analyze）只计一次 */
const DEDUPE_MS = 5 * 60 * 1000;

export type TaskDomain = "game" | "tool" | "data" | "network" | "vision" | "audio";

/** 域名 → 展示名（升级卡 / 推荐面板文案用） */
export const DOMAIN_LABEL: Record<TaskDomain, string> = {
  game: "小游戏",
  tool: "桌面工具",
  data: "数据大屏 / 报表",
  network: "网络 / 爬虫",
  vision: "图像识别",
  audio: "音视频",
};

/** 域名 → 精选榜单匹配关键词（只做「域内推荐」，不做泛搜） */
export const DOMAIN_KEYWORDS: Record<TaskDomain, string[]> = {
  game: ["游戏", "game", "贪吃蛇", "打地鼠", "五子棋", "扫雷", "2048", "飞机大战", "canvas"],
  tool: ["工具", "tool", "转换", "生成器", "编辑器", "计算器", "二维码", "ocr"],
  data: ["数据", "大屏", "看板", "dashboard", "可视化", "报表", "图表", "echarts"],
  network: ["爬虫", "抓取", "网络", "请求", "http", "api", "接口", "下载"],
  vision: ["图像", "识别", "视觉", "opencv", "人脸", "车牌", "ocr"],
  audio: ["音频", "音乐", "语音", "声音", "播放器", "ffmpeg", "tts"],
};

export interface DomainStat {
  domain: TaskDomain;
  /** 最近 30 天内该域的任务次数 */
  count: number;
  lastAt: number;
  lastUiType: string;
  lastLanguage: string;
}

export interface GapStat {
  /** 缺的实体：命令名 / 模块名 / 工具链 id */
  entity: string;
  kind: string;
  count: number;
  lastAt: number;
}

interface Persisted {
  domains: DomainStat[];
  gaps: GapStat[];
  /** 去重用的上一条需求（原文 + 时间） */
  lastGoal: string;
  lastGoalAt: number;
}

function empty(): Persisted {
  return { domains: [], gaps: [], lastGoal: "", lastGoalAt: 0 };
}

function isDomain(v: string): v is TaskDomain {
  return v === "game" || v === "tool" || v === "data" || v === "network" || v === "vision" || v === "audio";
}

function readPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return empty();
    const p = JSON.parse(raw) as Partial<Persisted>;
    const domains: DomainStat[] = Array.isArray(p.domains)
      ? p.domains
          .filter((d): d is DomainStat => !!d && isDomain(String(d.domain)))
          .map((d) => ({
            domain: d.domain,
            count: Math.max(0, Number(d.count) || 0),
            lastAt: Math.max(0, Number(d.lastAt) || 0),
            lastUiType: String(d.lastUiType ?? ""),
            lastLanguage: String(d.lastLanguage ?? ""),
          }))
      : [];
    const gaps: GapStat[] = Array.isArray(p.gaps)
      ? p.gaps
          .filter((g) => !!g && typeof g.entity === "string" && g.entity)
          .map((g) => ({
            entity: String(g.entity),
            kind: String(g.kind ?? ""),
            count: Math.max(0, Number(g.count) || 0),
            lastAt: Math.max(0, Number(g.lastAt) || 0),
          }))
      : [];
    return {
      domains,
      gaps,
      lastGoal: String(p.lastGoal ?? ""),
      lastGoalAt: Math.max(0, Number(p.lastGoalAt) || 0),
    };
  } catch {
    return empty();
  }
}

/** 归一化需求文本（去空白，用于去重） */
function normGoal(goal: string): string {
  return (goal ?? "").replace(/\s+/g, " ").trim();
}

export const useTaskProfileStore = defineStore("taskProfile", {
  state: () => readPersisted(),
  getters: {
    /** 常用任务域（30 天窗口，按次数降序；最多 limit 个） */
    topDomains(): (limit?: number) => DomainStat[] {
      return (limit = 3) => {
        const since = Date.now() - WINDOW_DAYS * 86_400_000;
        return this.domains
          .filter((d) => d.count > 0 && d.lastAt >= since)
          .slice()
          .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
          .slice(0, Math.max(0, limit));
      };
    },
    /** 常用任务的人话摘要（如「小游戏 · 数据大屏 / 报表」） */
    summary(): string {
      return this.domains
        .filter((d) => d.count > 0 && d.lastAt >= Date.now() - WINDOW_DAYS * 86_400_000)
        .slice()
        .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
        .slice(0, 3)
        .map((d) => DOMAIN_LABEL[d.domain])
        .join(" · ");
    },
    /** 真实发生过、值得补位的能力缺口（按次数降序） */
    activeGaps: (s) =>
      s.gaps
        .filter((g) => g.count > 0)
        .slice()
        .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt),
  },
  actions: {
    persist() {
      try {
        localStorage.setItem(
          KEY,
          JSON.stringify({
            domains: this.domains,
            gaps: this.gaps,
            lastGoal: this.lastGoal,
            lastGoalAt: this.lastGoalAt,
          }),
        );
      } catch {
        /* 本地存储不可用：本次会话仍生效，只是不记忆 */
      }
    },

    /**
     * 记录一次真实需求分析结果。
     * 同一句需求 5 分钟内重复调用（语言校正 / 澄清重跑）不重复计数。
     */
    record(input: {
      goal: string;
      domain: string;
      uiType?: string;
      language?: string;
    }): void {
      const goal = normGoal(input.goal);
      const domain = (input.domain || "").trim();
      if (!goal || !isDomain(domain)) return; // 域不明 = 不猜、不统计
      const now = Date.now();
      if (this.lastGoal === goal && now - this.lastGoalAt < DEDUPE_MS) {
        this.lastGoalAt = now;
        this.persist();
        return;
      }
      const hit = this.domains.find((d) => d.domain === domain);
      if (hit) {
        hit.count += 1;
        hit.lastAt = now;
        hit.lastUiType = input.uiType ?? hit.lastUiType;
        hit.lastLanguage = input.language ?? hit.lastLanguage;
      } else {
        this.domains.push({
          domain,
          count: 1,
          lastAt: now,
          lastUiType: input.uiType ?? "",
          lastLanguage: input.language ?? "",
        });
      }
      this.lastGoal = goal;
      this.lastGoalAt = now;
      this.persist();
    },

    /** 记录一次真实能力缺口（同一实体累计次数，供推荐面板排序） */
    recordGap(entity: string, kind: string): void {
      const e = (entity || "").trim();
      if (!e) return;
      const now = Date.now();
      const hit = this.gaps.find((g) => g.entity === e);
      if (hit) {
        hit.count += 1;
        hit.lastAt = now;
        hit.kind = kind || hit.kind;
      } else {
        this.gaps.push({ entity: e, kind: kind || "", count: 1, lastAt: now });
      }
      // 只保留最近 30 条，防止无限增长
      this.gaps = this.gaps.slice(-30);
      this.persist();
    },

    /** 用户已处理 / 不再关心的缺口 */
    dismissGap(entity: string): void {
      this.gaps = this.gaps.filter((g) => g.entity !== entity);
      this.persist();
    },

    reset(): void {
      this.domains = [];
      this.gaps = [];
      this.lastGoal = "";
      this.lastGoalAt = 0;
      this.persist();
    },
  },
});
