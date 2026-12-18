// 👦 儿童模式（极简模式）：把平台变成「自然语言版 Scratch」。
// 开启后隐藏执行日志 / 代码预览等硬核面板，主界面只剩大输入框 + 游戏大厅。
// 同时自动锁定 kid_game_ui 技能：孩子做出来的必须是高颜值 H5 小游戏（套 WebView 壳成 exe），
// 绝不弹控制台黑框，也绝不走 C++/APK 链路。
import { defineStore } from "pinia";
import { buildIntake } from "./intake";
import { isPureChatTurn } from "./requirement";
import { useSkillsStore } from "./skills";

/** 进入儿童模式前的大人技能，退出时还原 */
const LS_PREV_SKILL = "webtoexe.kidmode.prevSkill";
/** 儿童模式强制使用的内置技能（马卡龙果冻风 H5 小游戏） */
const KID_SKILL = "kid_game_ui";
/** 🎨 魔法换色：主题色持久化 key */
const LS_THEME = "webtoexe.kidmode.themeColor";
/** 默认蜜桃粉 */
export const KID_DEFAULT_COLOR = "#FFB6C1";
/** 预设调色盘：大号色块（名字 + 颜色 + 寓意）。寓意只做家长侧提示，不占据界面文字。 */
export type KidPaletteItem = { name: string; color: string; hint?: string };
export const KID_PALETTE: KidPaletteItem[] = [
  { name: "蜜桃粉", color: "#FFB6C1", hint: "温柔、治愈" },
  { name: "天空蓝", color: "#87CEEB", hint: "自由、开阔" },
  { name: "薄荷绿", color: "#98E6B0", hint: "清新、安心" },
  { name: "鹅黄", color: "#FFE08A", hint: "明亮、轻快" },
  { name: "香芋紫", color: "#C9A7F5", hint: "梦幻、想象" },
  // ---- 品牌色板（8 组自然主题）：色号按给定 hex，缺失的按 CMYK 换算补全，寓意原样保留 ----
  { name: "瓜绿", color: "#3C6F38", hint: "希望、治愈、新生" },
  { name: "萝卜橙", color: "#F26C0F", hint: "活力、时尚、温暖" },
  { name: "茄紫", color: "#602A6A", hint: "神秘、感性、高贵" },
  // 椒红：原始给的是 #320000（明显笔误，近黑），按 CMYK 13/95/100/0 的红色系取 #B32424
  { name: "椒红", color: "#B32424", hint: "热情、力量、浪漫" },
  { name: "青梨", color: "#9BB344", hint: "生机、自然、平衡" },
  { name: "天蓝", color: "#4CACE2", hint: "希望、自由、理智" },
  { name: "麦黄", color: "#F6AC2D", hint: "奢华、阳光、明亮" },
  // 大地棕：原表只给 CMYK 53/66/92/14，按 CMYK→sRGB 换算补为 #674A11
  { name: "大地棕", color: "#674A11", hint: "典雅、温柔" },
];

/** 归一化 hex：支持 #RGB / #RRGGBB，非法回退默认蜜桃粉 */
export function normalizeHex(input: string): string {
  let h = (input || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(h)) h = h.split("").map((c) => c + c).join("");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return KID_DEFAULT_COLOR;
  return "#" + h.toUpperCase();
}

/** 主色拼透明度：hex + alpha(0~1) → 8 位 hex（如 #FFB6C1 + 0.2 → #FFB6C133） */
export function withAlpha(hex: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  const v = Math.round(a * 255).toString(16).padStart(2, "0");
  return normalizeHex(hex) + v.toUpperCase();
}

/** 相对亮度（WCAG 公式） */
function luminance(hex: string): number {
  const h = normalizeHex(hex);
  const r = parseInt(h.slice(1, 3), 16) / 255;
  const g = parseInt(h.slice(3, 5), 16) / 255;
  const b = parseInt(h.slice(5, 7), 16) / 255;
  const f = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** 视觉防呆：自动选对比文字色——浅底深字 / 深底浅字（防纯白/纯黑看不见） */
export function contrastText(hex: string): string {
  return luminance(hex) > 0.55 ? "#3A3040" : "#FFFFFF";
}

/** 加深（ratio>0）或提亮（ratio<0）主题色，用于标题/强调 */
export function shade(hex: string, ratio: number): string {
  const h = normalizeHex(hex);
  const c = (i: number) => {
    const v = parseInt(h.slice(i, i + 2), 16);
    const out = ratio >= 0 ? v * (1 - ratio) : v + (255 - v) * -ratio;
    return Math.max(0, Math.min(255, Math.round(out)));
  };
  return (
    "#" +
    [c(1), c(3), c(5)].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()
  );
}

/** 背景中段色：向白色靠拢 55%，避免纯黑/纯白直接当背景（防瞎眼） */
export function softBg(hex: string): string {
  const h = normalizeHex(hex);
  const c = (i: number) => {
    const v = parseInt(h.slice(i, i + 2), 16);
    return Math.round(v + (255 - v) * 0.55);
  };
  return (
    "#" +
    [c(1), c(3), c(5)].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()
  );
}

/** 启动时读取持久化主题色（SSR/异常安全） */
function readTheme(): string {
  try {
    if (typeof localStorage === "undefined") return KID_DEFAULT_COLOR;
    return normalizeHex(localStorage.getItem(LS_THEME) || KID_DEFAULT_COLOR);
  } catch {
    return KID_DEFAULT_COLOR;
  }
}

/** 音效持久化 key；只有显式存过 "0" 才算关 */
const LS_SOUND = "webtoexe.kidmode.sound";

function readSound(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    return localStorage.getItem(LS_SOUND) !== "0";
  } catch {
    return true;
  }
}

/** 复合任务告知（口径：复合任务只能在开发者 API 模式做，会产生费用；儿童模式只告知、不执行） */
export const KID_COMPOUND_NOTICE =
  "这是由好几步组成的复合任务，儿童模式做不了哦。请家长到「开发者模式（API）」里做，会产生费用。";

/**
 * 儿童模式的复合任务闸门（纯函数，不调模型）：
 * 一句话里有多件事 / 要分析、写报告、改现有项目 / 挂了目标目录 → 返回告知文案；可以做 → 返回空串。
 * 孩子说的「做一个会分析颜色的小游戏」里的「分析」是在描述游戏，不算复合任务。
 */
export function kidCompoundNotice(text: string): string {
  const t = text.trim();
  if (!t) return "";
  // 纯闲聊 / 常识问答（为什么天是蓝的、你好呀…）→ 放行，绝不误伤陪伴。
  // 这类文本 buildIntake 可能仍带 analyze 目标（被下方 some(kind!=="build") 误判复合），
  // 先走 kidShouldBuild 分流判据：只有「明确要做东西」才可能触发复合闸门。
  if (!kidShouldBuild(t)) return "";
  const r = buildIntake(t);
  if (r.mode === "chat") return "";
  const compound = r.mode === "multi" || !!r.targetDir || r.goals.some((g) => g.kind !== "build");
  if (!compound) return "";
  const makingGame = /(游戏|小游戏|动画|故事|画)/.test(t) && /(做|写|画|变|编|创建)/.test(t);
  if (r.mode !== "multi" && !r.targetDir && makingGame) return "";
  return KID_COMPOUND_NOTICE;
}

/**
 * 儿童模式的「要做东西」判据 —— 决定这一句话走哪条通道：
 *   - false（闲聊 / 问答 / 情绪表达）→ 免费池直接回话，不建项目、不写盘、不占网页 AI；
 *   - true（游戏 / 软件 / 工具 / 改现有作品）→ 交给 API → 豆包 / DeepSeek 网页 AI 出码。
 *
 * 为什么不直接用 buildIntake().mode：它把「我今天有点不开心」这类情绪表达归到 analyze，
 * 在成人链路里没问题，但在儿童模式会被当成任务去开工。这里补一层儿童语义：
 * 只有明确提到产物名词，或同时命中「制作/修改动词 + build/modify 目标」才算要制作。
 */
const KID_PRODUCT_RE =
  /游戏|小游戏|动画|电子宠物|宠物|小工具|工具|软件|程序|网页|网站|小程序|app\b|应用|画板|画图|海报|贺卡|卡片|绘本|故事书|钢琴|迷宫|计算器|时钟|闹钟|日历|播放器|地图|机器人|小车|积木|拼图|消消乐|扫雷|贪吃蛇|打地鼠|俄罗斯方块|五子棋|井字棋|赛车|飞机/i;

/** 制作 / 修改动词：出现且确实有 build/modify 目标时，才认定「要开工」 */
const KID_MAKE_RE =
  /做|画|写|设计|生成|制作|开发|实现|搭建|创建|编|变|改|加|换|删|去掉|修|优化|放大|缩小/;

/** 这一句话是要「做东西」（true）还是「聊聊天」（false） */
export function kidShouldBuild(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  // 打招呼 / 感谢 / 情绪 / 陪伴：一律按聊天处理（先让孩子被听见，不急着开工）
  if (isPureChatTurn(t)) return false;
  // 明确提到产物名词（游戏、动画、小工具…）→ 要做
  if (KID_PRODUCT_RE.test(t)) return true;
  const r = buildIntake(t);
  if (r.mode === "chat") return false;
  // 没有真正的「做/改」目标时（多为分析、询问），儿童模式按聊天处理
  if (!r.goals.some((g) => g.kind === "build" || g.kind === "modify")) return false;
  return KID_MAKE_RE.test(t);
}

/** 制作过程的四步（只按真实阶段映射，不编百分比） */
export const KID_STEPS = ["想点子", "画界面", "做游戏", "检查"] as const;

/**
 * 🎓 学什么：可选学科 + 对应的知识点位。
 * 「随便玩」= 不硬塞知识（技能正文要求：没说学什么就做纯好玩）。
 * 只做「拼进指令」这一层，怎么把概念写进玩法由 kid_game_ui 技能的「知识承载」决定。
 */
export const KID_LEARNING_TOPICS = [
  { icon: "🎲", label: "随便玩", word: "" },
  { icon: "🔢", label: "数学", word: "100 以内加减法与凑十法" },
  { icon: "📖", label: "语文", word: "识字与词语搭配" },
  { icon: "🔤", label: "英语", word: "常用单词与拼写" },
  { icon: "🔬", label: "科学", word: "常见自然现象的因果" },
  { icon: "🧠", label: "编程", word: "顺序、循环与条件判断" },
] as const;

/** 学科标签 → 知识点位（未知标签返回空串） */
export function kidTopicWord(label: string): string {
  return KID_LEARNING_TOPICS.find((t) => t.label === label)?.word ?? "";
}

/**
 * 把「要教的知识」拼进指令（纯函数，可单测）：
 * 没选学科（或标签未知）→ 原样返回，绝不硬塞知识。
 */
export function withLearningTopic(text: string, label: string): string {
  const t = String(text ?? "").trim();
  const word = kidTopicWord(label);
  if (!word) return t;
  return `${t}\n\n【要教的知识】${word}。把概念写进游戏规则（不是弹窗答题），玩完在结算页用一句话说明用到了什么。`;
}

/**
 * 制作进度：0 起步 / 1 在出界面 / 2 在做（编译）/ 3 在检查 / 4 做好了。
 * 输入是主循环与构建状态灯的真实取值，映射错了宁可停在原地，也不往前跳。
 */
export function kidProgressStep(input: {
  phase: string;
  routing?: boolean;
  extracting?: boolean;
  stage?: string;
}): number {
  if (input.stage === "done" || input.phase === "success") return 4;
  if (input.phase === "testing" || input.phase === "cooldown") return 3;
  if (input.phase === "compiling") return 2;
  if (input.extracting || input.routing || input.phase === "waiting") return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// 🧪 两分钟自检 + 🎈 玩完反思
//
// 自检解决「做好了但没法玩、字太小、点按钮没反应」这类只有玩过才发现的问题；
// 反思解决「做完就忘」——让孩子说出好玩在哪、卡在哪、下次加什么。两者都只做加法，
// 不改变主循环：自检就是一条普通指令，反思只落本地记录（家长可回看，不上传）。
// ---------------------------------------------------------------------------

/** 做好后的自检清单（孩子点一下，AI 按这份清单过一遍） */
export const KID_SELF_CHECK_ITEMS = [
  "点「开始」能进游戏，按钮有反应",
  "字看得清，颜色不刺眼",
  "得分 / 输赢有提示，不会卡住",
  "声音能关掉（本来就没声音也行）",
] as const;

/** 两分钟自检提示词（纯函数，可单测）：只自检、不重写，有问题只改必要的几行 */
export function kidSelfCheckPrompt(idea: string): string {
  const what = String(idea ?? "").trim() || "刚做好的小游戏";
  return [
    `帮我把「${what}」做一次两分钟自检，只看这 ${KID_SELF_CHECK_ITEMS.length} 件事：`,
    ...KID_SELF_CHECK_ITEMS.map((s, i) => `${i + 1}. ${s}`),
    "只改确实有问题的几行，不要重写整个游戏；都正常就用一句话告诉我都正常。",
  ].join("\n");
}

/** 玩完反思三问：好玩在哪 / 卡在哪 / 下次加什么 */
export const KID_REFLECT_QUESTIONS = [
  "这个游戏哪里最好玩？",
  "哪里让你卡住或者不开心？",
  "下次想给它加什么新东西？",
] as const;

export interface KidReflection {
  /** unix 毫秒 */
  at: number;
  /** 玩的哪个游戏 */
  game: string;
  /** 三问的回答（可为空串，不强制填） */
  answers: string[];
}

/** 只保留最近 limit 条（纯函数，可单测）：按时间倒序，坏数据不至于无限涨 */
export function trimReflections(list: KidReflection[], limit = 20): KidReflection[] {
  return [...list].sort((a, b) => b.at - a.at).slice(0, Math.max(0, limit));
}

const LS_REFLECT = "webtoexe.kidmode.reflections";

/** 读本地反思记录（损坏当空，绝不阻断儿童界面） */
export function readReflections(): KidReflection[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_REFLECT) ?? "[]");
    return Array.isArray(raw) ? trimReflections(raw as KidReflection[]) : [];
  } catch {
    return [];
  }
}

/** 追加一条反思并落盘，返回最新列表 */
export function appendReflection(game: string, answers: string[]): KidReflection[] {
  const list = trimReflections([{ at: Date.now(), game, answers }, ...readReflections()]);
  try {
    localStorage.setItem(LS_REFLECT, JSON.stringify(list));
  } catch {
    // 存储失败不影响本次记录在内存里可见
  }
  return list;
}

export const useKidmodeStore = defineStore("kidmode", {
  state: () => ({
    // 冷启动默认专业模式；App.vue 会读启动模式记忆，上次用儿童模式时自动调 set(true) 恢复
    enabled: false,
    // 🎨 魔法换色：主题色（本地持久化，默认蜜桃粉）
    themeColor: readTheme(),
    // 🔊 音效开关（本地持久化，默认开）：教室 / 夜里可以关掉
    sound: readSound(),
    // 🎈 玩完反思记录（本地持久化，家长可回看）
    reflections: readReflections(),
  }),
  actions: {
    async toggle(): Promise<void> {
      await this.set(!this.enabled);
    },
    /** 🔊 音效开关：持久化 */
    setSound(on: boolean): void {
      this.sound = on;
      try {
        localStorage.setItem(LS_SOUND, on ? "1" : "0");
      } catch {
        // 存储失败不影响本次
      }
    },
    /** 🎨 魔法换色：更新主题色并持久化 */
    setThemeColor(color: string): void {
      this.themeColor = normalizeHex(color);
      try {
        localStorage.setItem(LS_THEME, this.themeColor);
      } catch {
        // 存储失败不影响本次换色
      }
    },
    /** 🎈 玩完反思：写入记录（只留最近 20 条，家长可回看） */
    saveReflection(game: string, answers: string[]): void {
      this.reflections = appendReflection(game, answers);
    },
    async set(on: boolean): Promise<void> {
      this.enabled = on;
      // 运行时窗口图标由 MainLayout 统一监听三模式状态后切换
      const skills = useSkillsStore();
      await skills.ensure();
      if (on) {
        // 锁定儿童游戏技能并记住之前的技能；本来就在用时无需记忆
        if (skills.current !== KID_SKILL && skills.list.some((s) => s.name === KID_SKILL)) {
          localStorage.setItem(LS_PREV_SKILL, skills.current);
        } else {
          // 已在儿童游戏技能：清掉上次遗留的记忆，避免退出时还原成上一个会话的旧技能
          localStorage.removeItem(LS_PREV_SKILL);
        }
        // select 会切到手动模式：儿童模式绝不走自动识别，避免孩子做出控制台黑框 / APK
        if (skills.list.some((s) => s.name === KID_SKILL))
          await skills.select(KID_SKILL, false);
      } else {
        const prev = localStorage.getItem(LS_PREV_SKILL);
        localStorage.removeItem(LS_PREV_SKILL);
        if (prev && prev !== skills.current && skills.list.some((s) => s.name === prev)) {
          await skills.select(prev, false);
        } else {
          // 没有需要还原的技能：退回默认的「✨ 自动识别」
          skills.selectAuto();
        }
      }
    },
  },
});
