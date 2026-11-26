// 👦 儿童模式（极简模式）：把平台变成「自然语言版 Scratch」。
// 开启后隐藏执行日志 / 代码预览等硬核面板，主界面只剩大输入框 + 游戏大厅。
// 同时自动锁定 kid_game_ui 技能：孩子做出来的必须是高颜值 H5 小游戏（套 WebView 壳成 exe），
// 绝不弹控制台黑框，也绝不走 C++/APK 链路。
import { defineStore } from "pinia";
import { buildIntake } from "./intake";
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
  const r = buildIntake(t);
  if (r.mode === "chat") return "";
  const compound = r.mode === "multi" || !!r.targetDir || r.goals.some((g) => g.kind !== "build");
  if (!compound) return "";
  const makingGame = /(游戏|小游戏|动画|故事|画)/.test(t) && /(做|写|画|变|编|创建)/.test(t);
  if (r.mode !== "multi" && !r.targetDir && makingGame) return "";
  return KID_COMPOUND_NOTICE;
}

/** 制作过程的四步（只按真实阶段映射，不编百分比） */
export const KID_STEPS = ["想点子", "画界面", "做游戏", "检查"] as const;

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

export const useKidmodeStore = defineStore("kidmode", {
  state: () => ({
    // 冷启动默认专业模式；App.vue 会读启动模式记忆，上次用儿童模式时自动调 set(true) 恢复
    enabled: false,
    // 🎨 魔法换色：主题色（本地持久化，默认蜜桃粉）
    themeColor: readTheme(),
    // 🔊 音效开关（本地持久化，默认开）：教室 / 夜里可以关掉
    sound: readSound(),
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
