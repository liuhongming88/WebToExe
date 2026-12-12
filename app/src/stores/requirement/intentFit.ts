/**
 * 意图一致性校验（requirement 子模块，P2-10 第三步）：
 * 用户直接在网页框输入的场景——绕开平台输入框、直接在网页 AI 里发需求时，
 * 平台仍要判断「生成的代码是不是他想要的东西」。只做零 token 的关键词覆盖检查：
 * 核心要素一个都没命中，就把需求改写清楚重发，绝不把答非所问的代码继续编译成 exe。
 * 纯函数，零 store 依赖，可独立单测。
 */

/** 不参与一致性判断的通用词（否则「写个游戏」会要求代码里出现「游戏」二字） */
const INTENT_GENERIC = new Set([
  "游戏", "软件", "程序", "应用", "网页", "网站", "页面", "系统", "功能", "界面", "工具", "平台", "项目",
  "帮我", "给我", "写个", "写一个", "做一个", "做个", "实现", "生成", "制作", "设计", "开发", "需要",
  "一个", "可以", "能够", "要求", "简单", "好看", "漂亮", "支持", "使用", "通过", "然后", "自己", "这个", "那个",
  "app", "code", "game", "test", "demo", "main", "html", "css", "cpp", "exe", "ui",
]);

/** 中文产品名 → 代码里常见的英文标识（覆盖不到就只比中文原文） */
const INTENT_SYNONYMS: Record<string, string[]> = {
  贪吃蛇: ["snake"], 俄罗斯方块: ["tetris"], 扫雷: ["mine", "minesweeper"], 打地鼠: ["mole", "whack"],
  迷宫: ["maze"], 乒乓球: ["pong"], 飞机大战: ["plane", "shooter"], 五子棋: ["gomoku"],
  计算器: ["calculator", "calc"], 天气: ["weather"], 时钟: ["clock"], 计时器: ["timer"],
  番茄钟: ["pomodoro"], 待办: ["todo"], 备忘录: ["memo", "note"], 记账: ["expense", "ledger"],
  音乐: ["audio", "music"], 画板: ["canvas", "paint"], 地图: ["map"], 聊天: ["chat"],
  登录: ["login", "signin"], 注册: ["register", "signup"], 搜索: ["search"],
};

/** 约束 / 形容词 / 验收口径：不进「代码里必须出现」的字面关键词表 */
const INTENT_CONSTRAINT_WORDS = [
  "可用", "能用", "可用性", "支持", "必须", "需要", "不要", "禁止", "中文字体", "字体",
  "深色", "浅色", "暗色", "简洁", "好看", "美观", "漂亮", "响应式", "圆角", "动画",
  "流畅", "无障碍", "离线", "兼容", "性能", "稳定", "安全", "不崩溃", "字号", "颜色",
  "布局", "适配", "打印", "导出", "保存", "存储", "键盘", "方向键", "触屏", "可打开",
];

function isIntentConstraint(s: string): boolean {
  return INTENT_CONSTRAINT_WORDS.some((w) => s.includes(w));
}

/**
 * 约束 → 实现等价物（只做行为校验，绝不要求代码里出现原字）。
 * 例：要求「深色」时，代码写 `#1e1e1e` / `prefers-color-scheme` 同样算满足；
 * 要求「能打印」时，`window.print()` 才是实现。
 */
export const CONSTRAINT_RULES: Array<{ label: string; re: RegExp; variants: string[] }> = [
  {
    label: "中文字体",
    re: /(中文字体|字体|font)/i,
    variants: ["font-family", "@font-face", "gb2312", "微软雅黑", "simhei", "noto", "font"],
  },
  {
    label: "深色主题",
    re: /(深色|暗色|dark\s*(mode|theme)?)/i,
    variants: ["#1e1e1e", "#121212", "#111", "#1a1a", "#222", "dark", "prefers-color-scheme"],
  },
  {
    label: "响应式",
    re: /(响应式|自适应|适配手机|移动端适配)/i,
    variants: ["@media", "flex", "grid", "viewport"],
  },
  {
    label: "圆角",
    re: /圆角/i,
    variants: ["border-radius", "roundrect", "createroundrectrgn"],
  },
  {
    label: "动画",
    re: /(动画|过渡效果)/i,
    variants: ["@keyframes", "transition", "animation", "settimeout"],
  },
  {
    label: "可打印",
    re: /(能打印|可打印|打印功能|window\.print)/i,
    variants: ["window.print", "print()", "@media print"],
  },
  {
    label: "导出文件",
    re: /(导出|下载文件|保存文件)/i,
    variants: ["blob", "download", "saveas", "createobjecturl", "fwrite", "ofstream"],
  },
  {
    label: "键盘控制",
    re: /(键盘|方向键|按键控制)/i,
    variants: ["keydown", "keyup", "arrow", "getasynckeystate", "wm_keydown"],
  },
];

/** 从需求里提取真正有辨识度的要素（最多 6 个），用于判断代码是否答非所问 */
export function requirementKeywords(text: string): string[] {
  const out: string[] = [];
  const push = (w: string) => {
    const k = String(w || "").trim().toLowerCase();
    if (k.length < 2 || k.length > 8) return;
    if (INTENT_GENERIC.has(k)) return;
    if (isIntentConstraint(k)) return;
    if (out.includes(k)) return;
    out.push(k);
  };
  const src = String(text);
  // ① 已知产品名优先：核心名词不能被前面的「做一个/帮我」等修饰词挤出名单
  for (const key of Object.keys(INTENT_SYNONYMS)) {
    if (src.includes(key)) push(key);
  }
  // ② 英文标识符（snake / calculator / chart …）
  for (const m of src.match(/[A-Za-z][A-Za-z0-9_]{1,}/g) ?? []) push(m);
  // ③ 其余中文段：先认已知名词，再清洗停用词后取名词块，约束词整段跳过
  const cjk = src.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const seg of cjk) {
    const known = Object.keys(INTENT_SYNONYMS).filter((k) => seg.includes(k));
    if (known.length) {
      known.forEach(push);
      continue;
    }
    if (isIntentConstraint(seg)) continue;
    const cleaned = seg
      .replace(/(帮我|给我|写个|写一个|做一个|做个|实现|生成|制作|设计|开发|需要|要求|可以|能够|一个)/g, " ")
      .trim();
    const chunks = cleaned
      .split(/[\s的了个一]/)
      .filter((s) => s.length >= 2 && s.length <= 6 && !isIntentConstraint(s));
    if (chunks.length) {
      chunks.slice(0, 2).forEach(push);
      continue;
    }
    if (seg.length <= 6) push(seg);
  }
  return out.slice(0, 6);
}

export interface IntentFitResult {
  ok: boolean;
  /** 硬关键词：名词性交付物，必须出现在产物里（或其英文别名） */
  keys: string[];
  /** 硬缺失：会导致「答非所问」重发 */
  missing: string[];
  /** 软缺失：约束/验收口径未找到行为等价物（只提示，不触发重发） */
  softMissing: string[];
}

/** 意图结论（语言 / 交付形态 / 域）：用于校正字面匹配，避免「明明交付形态对、却按另一套词表判错」 */
export interface IntentFitContext {
  language?: string;
  uiType?: string;
  domain?: string;
}

/** 同一要素在不同交付形态下的实现痕迹（与意图结论共用，而不是各算各的） */
function contextAliases(key: string, ctx?: IntentFitContext): string[] {
  if (!ctx) return [];
  const htmlLike =
    ctx.language === "html" ||
    ctx.uiType === "web" ||
    ctx.uiType === "dashboard" ||
    ctx.uiType === "mobile";
  const out: string[] = [];
  if (htmlLike) {
    if (["界面", "窗口", "页面", "布局"].includes(key)) out.push("<div", "<body", "html", "css");
    if (["图表", "看板", "大屏"].includes(key)) out.push("canvas", "svg", "echarts", "chart");
    if (key === "按钮") out.push("<button", "btn");
  } else if (ctx.language === "cpp") {
    if (["界面", "窗口", "按钮"].includes(key)) out.push("createwindow", "hwnd", "winmain", "button");
    if (["图表", "看板", "大屏"].includes(key)) out.push("gdi", "rectangle", "lineto");
  }
  return out;
}

export function checkIntentFit(
  requirement: string,
  code: string,
  ctx?: IntentFitContext,
): IntentFitResult {
  const keys = requirementKeywords(requirement);
  const hay = String(code || "").toLowerCase();
  const missing: string[] = [];
  for (const k of keys) {
    const variants = [
      k,
      ...(INTENT_SYNONYMS[k] ?? []),
      ...contextAliases(k, ctx),
    ].map((v) => v.toLowerCase());
    if (!variants.some((v) => hay.includes(v))) missing.push(k);
  }
  // 约束走行为等价校验：命中规则但产物里找不到任何实现痕迹 → 软缺失（不打断交付）
  const softMissing: string[] = [];
  for (const rule of CONSTRAINT_RULES) {
    if (!rule.re.test(requirement)) continue;
    if (rule.variants.some((v) => hay.includes(v.toLowerCase()))) continue;
    softMissing.push(rule.label);
  }
  return { ok: missing.length === 0, keys, missing, softMissing };
}

/** 功能域锁定块：主脑生成必须按域实现，禁止跑偏成其它类型程序（真机教训：数据看板被写成打地鼠）。 */
export function domainLockBlock(domain: string): string {
  const lock: Record<string, string> = {
    data: "数据处理/可视化：必须生成数据看板/大屏（图表+表格+指标+数据流），严禁生成游戏、计算器、记事本等无关程序。",
    game: "游戏：必须生成可玩的小游戏（交互逻辑+分数/状态+胜负判定），严禁生成数据报表、看板、工具等无关程序。",
    tool: "实用工具：必须生成用户点名的工具（计算器/转换器/生成器等），严禁生成游戏、大屏等无关程序。",
    vision: "图像/视觉：必须围绕图像识别/处理实现，严禁生成无关程序。",
    network: "网络/爬虫：必须围绕网络请求/抓取实现，严禁生成无关程序。",
    audio: "音频/语音：必须围绕音频处理实现，严禁生成无关程序。",
  };
  return lock[domain] ? `\n\n【功能域锁定】${lock[domain]}` : "";
}
