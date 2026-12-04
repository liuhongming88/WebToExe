// 🎨 三套 design tokens 预设：极简 / 仪表盘 / 儿童。
//
// 三套预设与平台三模式联动（见 App.vue 的 data-mode 三态）：
//   - 开发者模式 (dev)  → 极简：代码优先，界面最朴素，把预算全花在功能上
//   - 普通/专业 (pro)   → 仪表盘：默认数据密集型控制台，指标卡 + 图表
//   - 儿童模式 (kid)    → 儿童：圆润糖果色，按钮超大，反馈活泼
//
// 注入方式：agent.ts 组装协议时，在「Project RAG 现有代码」块之后追加一格
// 「界面设计基调」块（RAG 层后一格），让 AI 生成的界面视觉与当前模式一致。
import { defineStore } from "pinia";
import { useKidmodeStore } from "./kidmode";
import { useDevmodeStore } from "./devmode";
import type { UiStyleTokens } from "../api/invoke";

export type DesignTokenId = "minimal" | "dashboard" | "kid";

export interface DesignTokenPreset {
  id: DesignTokenId;
  name: string;
  /** 注入 agent.ts 协议的提示块（RAG 层后一格） */
  block: string;
}

/**
 * 🎨 UI Cloner 复刻得到的设计令牌（运行时状态，非 Pinia）。
 * 模块级变量即可——agent.ts 在发送前读取最新值，无需响应式重算。
 * source：复刻来源（网址 / 截图文件路径 / 视觉模型），供 UI 标注与测试断言。
 */
let cloneTokens: UiStyleTokens | null = null;
let cloneSource = "";

/** 写入克隆令牌（UI Cloner 成功提取后调用），source 为复刻来源标注 */
export function setCloneTokens(tokens: UiStyleTokens, source: string): void {
  cloneTokens = tokens;
  cloneSource = source;
}

/** 清除克隆令牌（用户点「取消复刻」/ 新会话时调用） */
export function clearCloneTokens(): void {
  cloneTokens = null;
  cloneSource = "";
}

/** 当前是否有生效的克隆令牌 */
export function hasCloneTokens(): boolean {
  return cloneTokens !== null;
}

/** 当前克隆令牌（只读，无则 null） */
export function currentCloneTokens(): UiStyleTokens | null {
  return cloneTokens;
}

/** 当前克隆来源标注 */
export function currentCloneSource(): string {
  return cloneSource;
}

/** 三套 design tokens 预设（天花板 3.1 简化版） */
export const DESIGN_TOKEN_PRESETS: Record<DesignTokenId, DesignTokenPreset> = {
  minimal: {
    id: "minimal",
    name: "极简",
    block: [
      "【界面设计基调：极简】",
      "- 整体风格：扁平极简，无渐变 / 无投影 / 无多余圆角，纯色块 + 1px 细边框，克制装饰。",
      "- 配色：中性灰白底，单一强调色（如 #2563EB 蓝），正文近黑 #111，禁用灰 #9CA3AF；",
      "   状态色仅用于必要的成功/错误提示，不做大面积彩色。",
      "- 布局：大留白、网格对齐、信息密度中；卡片边框细、间隔均匀，避免花哨动效。",
      "- 字体：无衬线（Segoe UI / Microsoft YaHei），正文 14px，标题加粗 16px，数值可等宽。",
      "- 动效：仅 hover 轻微变色或 0.15s 过渡，禁止弹跳 / 3D / 粒子等喧宾夺主的动画。",
      "- 优先级：功能与可读性 > 视觉装饰；控件用标准样式即可，不追求视觉打磨。",
    ].join("\n"),
  },
  dashboard: {
    id: "dashboard",
    name: "仪表盘",
    block: [
      "【界面设计基调：仪表盘】",
      "- 整体风格：数据密集型控制台，卡片网格布局（8px 栅格），大量指标卡 + 图表（折线 / 柱状 / 进度环）。",
      "- 配色：深色或浅色面板底，强调色 #3B82F6 蓝；状态色齐全（成功 #22C55E / 警告 #F59E0B / 危险 #EF4444）。",
      "- 布局：顶部导航 + 侧边菜单 + 内容区；指标卡带大号数值 + 环比升降箭头；图表用折线 / 柱状，坐标轴清晰。",
      "- 字体：无衬线；指标数字用等宽（Consolas）28px 加粗，标题 16px，正文 13px。",
      "- 动效：数据刷新时数值滚动 / 进度条 / 图表平滑过渡（0.3s），保持信息实时感。",
      "- 数据展示：优先用表格与图表表达，少用大段文字；关键指标置顶，次要数据分组折叠。",
    ].join("\n"),
  },
  kid: {
    id: "kid",
    name: "儿童",
    block: [
      "【界面设计基调：儿童】",
      "- 整体风格：马卡龙果冻风，超大圆角（20px+）、立体渐变阴影，背景用柔和渐变（淡粉 #FFE3F1 → 天蓝 #D6F0FF），素材只用 emoji / 纯 CSS 卡通图形。",
      "- 配色：马卡龙低饱和（薄荷绿 #B5EAD7 / 淡粉 #FFB7C5 / 淡紫 #C7CEEA / 奶油 #FFF1E6），文字深可可 #5A3E54，禁止纯黑底与刺眼撞色。",
      "- 布局：卡片大而少，按钮超大（≥ 120×56、圆角 20px+），内容居中、间距宽松，一屏一主题。",
      "- 字体：圆润字体（Comic Sans MS / 微软雅黑 / PingFang SC），正文 ≥ 20px，标题 ≥ 40px 加粗，计分板 ≥ 32px。",
      "- 动效：按钮 :active 缩放 0.95、得分数字弹跳、胜利撒纯 CSS 彩纸 + 缩放弹窗，反馈活泼但不过度。",
      "  - 引导：操作提示用大图标 + 短句，少用纯文字说明；出错用可爱表情 + 鼓励语，不说教。",
    ].join("\n"),
  },
};

/**
 * Apple HIG 设计令牌块（叠加块，不占三模式槽位）。
 *
 * 来源：apple-design-skill 的 apple-tokens.css，只保留 Web 产物可用的变量级数值。
 * 定位：用户明确要「苹果风 / Apple 式 / iOS 感 / 原生质感」时，在现有基调块之后追加，
 *       用真实系统色与尺寸覆盖泛化的视觉描述；不改变三模式（minimal/dashboard/kid）映射。
 */
export const APPLE_HIG_TOKEN_BLOCK = [
  "【界面设计基调：Apple HIG（叠加，优先级高于泛化描述）】",
  "- 配色（浅 / 深双值，用 CSS 变量 + light-dark() 或 prefers-color-scheme 实现）：",
  "  --tint: #0088FF / #0091FF（system-blue）；--tint-fill: #0A6FE0（蓝底白字必须用它，4.75:1）",
  "  --bg: #FFFFFF / #000000；--bg-secondary: #F2F2F7 / #1C1C1E",
  "  --label: #000000 / #FFFFFF；--label-secondary: rgba(60,60,67,.6) / rgba(235,235,245,.6)",
  "  --separator: rgba(60,60,67,.29) / rgba(84,84,88,.6)；--fill: rgba(120,120,128,.2) / rgba(120,120,128,.36)",
  "  状态色：红 #FF383C/#FF4245、绿 #34C759/#30D158、橙 #FF8D28/#FF9230、黄 #FFCC00/#FFD600",
  "- 字体：-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif",
  "  正文 17px / 行高 22px；标题 28px；脚注 13px；≥20px 标题用字距 -0.02em ~ -0.026em",
  "- 间距：4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64；页面边距 16 或 20px；阅读宽度 ≤ 42rem",
  "- 圆角：6 / 8 / 12 / 20 / 26 / 999(capsule)；主按钮胶囊形 999px",
  "- 触控：≥ 44×44px；相邻可点元素间距 ≥ 8px",
  "- 动效：200ms（反馈）/ 450ms（转场），cubic-bezier(.22,1,.36,1)；必写 prefers-reduced-motion 兜底",
  "- 材质：backdrop-filter: blur(24px) saturate(180%)，必须同时写 -webkit- 前缀与 @supports 实色降级",
  "- 深色模式：color-scheme: light dark 必声明，颜色走 light-dark() 双值",
].join("\n");

/** 需求里是否明确点名了 Apple 风格（用于决定是否叠加 APPLE_HIG_TOKEN_BLOCK） */
export function isAppleHigRequest(requirement?: string): boolean {
  const text = String(requirement ?? "");
  return /苹果风|苹果设计|Apple\s*(风|式|风格|design)|iOS\s*(风|感|风格)|macOS\s*(风|感|风格)|原生质感|HIG|human\s+interface/i.test(
    text,
  );
}

/**
 * 根据当前三模式返回对应 design tokens 块。
 * 映射（按产品实际三态 kid/dev/pro，与 ModeSwitch.vue 完全一致）：
 *   - 儿童模式 (kid) → 儿童：马卡龙色系 + 超大圆角 + 糖果色（强制注入）
 *   - 开发者模式 (dev) → 极简：代码优先，界面最朴素（与 devmode CONSTRAINT 一致）
 *   - 专业/普通 (pro，默认) → 仪表盘：数据密集型控制台，指标卡 + 图表
 */
export function currentDesignTokenBlock(): string {
  // 🎨 UI Cloner 复刻令牌最高优先级：用户显式复刻某 UI，强制按它复刻
  if (cloneTokens && cloneTokens.tokensBlock) return cloneTokens.tokensBlock;
  const kid = useKidmodeStore();
  if (kid.enabled) return DESIGN_TOKEN_PRESETS.kid.block;
  const dev = useDevmodeStore();
  if (dev.enabled) return DESIGN_TOKEN_PRESETS.minimal.block;
  return DESIGN_TOKEN_PRESETS.dashboard.block;
}

/** 当前模式对应的 tokens 预设 id（供界面标注 / 测试断言） */
export function currentDesignTokenId(): DesignTokenId {
  const kid = useKidmodeStore();
  if (kid.enabled) return "kid";
  const dev = useDevmodeStore();
  if (dev.enabled) return "minimal";
  return "dashboard";
}
