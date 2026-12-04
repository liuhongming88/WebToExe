// UI 设计智能层（平台内置）
//
// 来源：把三个开源 Agent Skill 蒸馏成平台可执行的硬规范：
//   ① Taste Skill 2.5（design-taste-frontend，Leonxlnx/taste-skill，MIT）
//      —— 负责「反 AI 味」、页面艺术指导、素材与文案底线。
//   ② UI UX Pro Max（nextlevelbuilder/ui-ux-pro-max-skill，MIT）
//      —— 负责可访问性、触控、响应式、排版、动效、表单、图表等体验质量门禁。
//   ③ Impeccable —— 负责交付前的「逐项打磨」：排版层级、间距节奏、状态齐全、交互反馈。
//
// 注入原则：
//   - 自动化：只要需求涉及界面 / 用户可见产物 / 设计要求，就自动注入（见 shouldApplyDesignIntelligence），
//     不要求用户点名「Apple 风」或明确说「帮我做设计」；纯控制台/算法/脚本不注入，避免浪费 token。
//   - 现有【界面设计基调】/ UI Cloner 令牌负责「视觉方向」，本层负责「质量底线 + 反 AI 味」。
//   - 视觉方向冲突时听设计基调；可访问性 / 触控 / 排版 / 性能 / 图表底线不可让步。
//   - 除本层（软约束）外，落盘阶段还有 designAudit（硬检查）自动兜底，见 utils/designAudit.ts。

export type DesignFlavor = "kid" | "pro" | "dev";
export type DesignSurface = "web" | "desktop";

export interface DesignIntelOptions {
  /** 当前技能语言 */
  language?: "html" | "cpp" | "python";
  /** 当前技能名（cpp_gui / cpp_qt / mobile_web ...） */
  skill?: string;
  /** 用户原始需求（用于识别 UI 意图） */
  requirement?: string;
  /** 平台模式：儿童 / 专业 / 开发者 */
  flavor?: DesignFlavor;
  /** Web 页面或桌面窗口 */
  surface?: DesignSurface;
}

/** UI 强特征：出现即认为需要设计智能层 */
const UI_INTENT_RE =
  /界面|页面|网页|前端|官网|落地页|着陆页|仪表盘|看板|大屏|可视化|管理后台|后台|控制台界面|登录页|注册页|设置页|个人中心|商城|电商|详情页|列表页|表单|弹窗|对话框|导航|菜单|卡片|图表|数据展示|UI|UX|app|小程序|dashboard|landing\s*page|web\s*app/i;

/** 纯后端/算法/脚本特征：命中且没有 UI 词时不注入 */
const NON_UI_RE =
  /控制台程序|命令行|算法|数据结构|脚本|爬虫|批处理|定时任务|守护进程|server|api\s*服务|数据库|编译器|解释器|leetcode/i;

/**
 * 用户可见应用：需求里没有「界面 / 页面」这类字眼，但产物必然是给人看、给人点的。
 * 典型：「做一个番茄钟」「写个扫雷」「做个记账小工具」——这类一律按 UI 任务对待，
 * 否则模型会交出一个纯功能壳子（无排版、无状态、无触控尺寸），这是历史返工的主要原因。
 */
const USER_VISIBLE_APP_RE =
  /计算器|记事本|文本编辑|待办|to-?do|清单|番茄|时钟|闹钟|日历|备忘|笔记|播放器|音乐|视频|相册|图库|聊天|通讯|博客|论坛|商城|购物车|电商|点餐|记账|密码管理|天气|地图|导航|问卷|投票|简历|作品集|官网|个人主页|小游戏|贪吃蛇|扫雷|五子棋|俄罗斯方块|连连看|2048|打砖块|飞机大战|桌面程序|桌面应用|工具软件|小工具|app\b|小程序/i;

/**
 * 明确的设计要求：配色 / 排版 / 视觉 / 交互 / 美化 / 风格 … 出现即视为「用户要设计」，
 * 哪怕当前技能是控制台技能，也要把质量门禁带上（用户既然提了设计，就不能只给功能）。
 */
const UI_DESIGN_RE =
  /配色|排版|版式|圆角|字号|字体|动效|动画|交互|视觉|样式|美化|美观|好看|高级感|设计感|UI\s*设计|视觉稿|高保真|响应式|深色模式|暗色模式|亮色模式|主题色|布局|间距|图标风格|拟物|扁平化/i;

/** 当前技能是否天然属于 UI 技能 */
function isUiSkill(skill?: string): boolean {
  if (!skill) return false;
  return (
    skill === "cpp_gui" ||
    skill === "cpp_qt" ||
    skill === "cpp_gui_beautifier" ||
    skill === "mobile_web" ||
    skill === "bigdata_dashboard" ||
    skill === "kid_game_ui" ||
    skill === "css_animation" ||
    skill === "gsap_explainer" ||
    skill === "svg_anatomy" ||
    skill.includes("dashboard") ||
    skill.includes("web") ||
    skill.includes("ui")
  );
}

/**
 * 是否需要注入设计智能层。
 * - HTML 一律视为 UI（单文件网页/套壳程序）；
 * - UI 技能直接命中；
 * - 其余按需求文本判定（三层，任一命中即注入）：
 *   ① UI 强特征（界面/页面/网页…）
 *   ② 用户可见应用（计算器/待办/扫雷…，没有 UI 字眼也算）
 *   ③ 明确的设计要求（配色/排版/动效/美化…）
 * - 纯控制台/算法任务仍然排除，避免给「排序算法」白烧 token；
 *   但这条优先级低于 ①②：需求里真的提到界面或用户可见产物时不排除。
 */
export function shouldApplyDesignIntelligence(opts: DesignIntelOptions): boolean {
  if (opts.language === "html") return true;
  if (isUiSkill(opts.skill)) return true;
  const text = (opts.requirement ?? "").trim();
  if (!text) return false;
  const uiIntent = UI_INTENT_RE.test(text);
  const visibleApp = USER_VISIBLE_APP_RE.test(text);
  const designTalk = UI_DESIGN_RE.test(text);
  if (!uiIntent && !visibleApp && !designTalk) return false;
  // 纯后端/算法：只有「界面」或「用户可见应用」这类硬信号才破例；单纯聊排版不算。
  if (NON_UI_RE.test(text) && !uiIntent && !visibleApp) return false;
  return true;
}

/** Taste Skill：反 AI 味与页面艺术指导（蒸馏版，非全文） */
const TASTE_RULES = [
  "【一、Taste Skill：反 AI 味与页面艺术指导】",
  "目标：做「一家好公司会真正上线」的网站/界面，像 figma.com、x.ai，而不是模板或 AI 拼贴。",
  "",
  "1. 先定业态，再定视觉。开工前先写清楚：产品类型（软件/游戏/硬件/实体商品/服务/门店）、卖什么、谁买、唯一主行动（购买/预约/试用/下载/导航）。",
  "   - 软件/SaaS/AI/开发者工具 → 真实产品 UI 直接出镜，不要用通用仪表盘冒充。",
  "   - 游戏 → 名称 + 类型 + 世界画面（真实素材或同题材真实照片）。",
  "   - 实体商品/服务/门店 → 真实照片主导；没有照片时用同品类真实照片作占位，并在交付说明里标注来源。",
  "   - 门店类禁止 shader/粒子/WebGL/装饰性动效，用照片、平色、字体和真实图标。",
  "",
  "2. 九条硬规矩：",
  "   ① 图片/渲染/视觉下方不写说明文字；授权信息统一放页脚一行。",
  "   ② 任何视口（1440/1024/768/390）下视觉区域都不能是空白占位。",
  "   ③ 一屏一个 section：首屏只放 hero；每个 section 在 1440×900 下 1–2 屏高，禁止下一个标题探头。",
  "   ④ 左右内容边缘必须对齐，栅格统一。",
  "   ⑤ 必须有克制的 hover 微动效：卡片抬升 2px、图片 1.02–1.03 缩放、按钮按下、下划线绘制；不要 tilt/轮播/定时切换标签。",
  "   ⑥ 真实照片优先；没有就用同品类授权照片，禁止用渐变块、emoji、抽象插画糊弄。",
  "   ⑦ 图标必须是真实产品/工具图标（SVG），禁止 emoji 当图标。",
  "   ⑧ 每页至少一个「设计记忆点」（dealt moment）：照片叙事、超大字体、真实产品特写三选一；技术类可加一个 shader/场景，非技术类不要。",
  "   ⑨ 地址只写街道/商圈，不写门牌号、邮编、坐标；联系方式用 .example 域名。",
  "",
  "3. 反 AI 味清单（命中任意一条即视为不合格）：",
  "   - 首屏左上角小号全大写 eyebrow 标签 + 中间渐变大标题 + 两个按钮的模板 hero。",
  "   - 无意义的紫蓝渐变、到处都是的玻璃拟态、静止也存在的重投影。",
  "   - 标题换行超过 2 行；正文灰底灰字；等宽字体当装饰标签。",
  "   - 三个圆角卡片排一排就叫「功能介绍」；整页只有图标 + 短句，没有真实产品画面。",
  "   - 为了动效而动效：滚动视差、卡片跟随、无 reduced-motion 兜底。",
  "",
  "4. 文案：",
  "   - h1 必须说清「品类 + 买家/场景」；首屏有一个硬事实（数字、价格、规格、覆盖范围）。",
  "   - 一屏只允许一个主行动；按钮 = 动词 + 对象（「预约看房」「下载客户端」），禁止「了解更多」单独出现。",
  "   - 软件/游戏页每屏正文 60–80 词；不写空话、不堆形容词、不编造客户和奖项。",
  "   - 中英文混排时标点统一；中文正文用全角标点。",
].join("\n");

/** UI UX Pro Max：体验质量门禁（蒸馏版，按优先级 1→10） */
const PRO_MAX_RULES = [
  "【二、UI UX Pro Max：体验质量门禁（按优先级 1→10，逐条自检）】",
  "1. 可访问性（CRITICAL）：正文对比度 ≥ 4.5:1；所有图片有 alt；键盘可完成主流程；焦点环必须可见；图标按钮必须有 aria-label。",
  "2. 触控与交互（CRITICAL）：可点区域 ≥ 44×44px；相邻可点元素间距 ≥ 8px；点击/提交必须有 loading 或状态反馈；禁止只靠 hover 触发核心功能。",
  "3. 性能（HIGH）：图片用 WebP/AVIF 并懒加载；为图片/图表预留尺寸，CLS < 0.1；禁止布局抖动与无上限的 DOM 增长。",
  "4. 风格一致性（HIGH）：同一页面只用一种风格；图标统一 SVG 线性/面性；禁止 emoji 当图标、禁止 flat 与拟物随机混用。",
  "5. 布局与响应式（HIGH）：移动优先；必须有 viewport meta；禁止横向滚动；禁止固定 px 宽容器；断点下内容不重叠、不裁切。",
  "6. 排版与颜色（MEDIUM）：正文 ≥ 16px、行高 ≈ 1.5；正文最小 12px；用语义化颜色 token，组件里禁止散落裸 hex；禁止灰底灰字。",
  "7. 动效（MEDIUM）：动效必须表达含义（层级、因果、空间连续）；时长按场景变化；禁止对 width/height 做动画；必须尊重 prefers-reduced-motion。",
  "8. 表单与反馈（MEDIUM）：标签必须可见，不能只用 placeholder；错误就近显示并说明如何修复；复杂表单分步/渐进披露。",
  "9. 导航（HIGH）：返回行为可预期；底部导航 ≤ 5 项；关键页面可深链；禁止导航层级过深。",
  "10. 图表与数据（LOW）：必须有图例与 tooltip；不能只靠颜色区分含义；空数据/加载/错误三态齐全；大数字用等宽字体。",
  "",
  "交付前自检（缺一即返工）：",
  "- 1440 / 768 / 390 三个宽度都无横向滚动、无内容重叠、无空白视觉区。",
  "- 首屏 3 秒内能回答「这是什么、给谁用、下一步做什么」。",
  "- 键盘 Tab 能走完主流程，焦点可见；关闭 hover 后功能仍可用。",
  "- 所有按钮/链接有明确文案；所有图片有 alt；所有表单有 label。",
  "- 没有 console 报错；没有 404 资源；没有用到网络外链（平台离线产物要求时）。",
].join("\n");

/** 桌面窗口（Win32 / Qt）适配规则 */
const DESKTOP_RULES = [
  "【三、桌面窗口适配（Win32 / Qt）】",
  "- 窗口默认尺寸 ≥ 1000×700，支持缩放；开启 DPI 感知（Win32: SetProcessDpiAwareness；Qt: AA_EnableHighDpiScaling）。",
  "- 8px 栅格：外边距 16/24px，控件间距 8/12px；同组控件基线对齐。",
  "- 控件高度 ≥ 32px，主按钮 ≥ 40px；可点区域 ≥ 44px；键盘 Tab 顺序符合视觉顺序。",
  "- 字体统一 Segoe UI / Microsoft YaHei；正文 14–16px，标题 18–24px；禁止宋体与系统默认丑字体。",
  "- 配色：一个中性底色 + 一个主色 + 成功/警告/危险三态；深色模式正文对比度仍 ≥ 4.5:1。",
  "- 所有耗时操作必须有进度/禁用态，禁止界面假死；错误用对话框或内联提示，禁止只写日志。",
  "- 图标用矢量或系统图标，禁止 emoji 充当功能图标；禁止无意义的渐变与阴影。",
].join("\n");

/** Impeccable：交付前逐项打磨（蒸馏版：排版 → 间距 → 状态 → 交互） */
const IMPECCABLE_RULES = [
  "【六、Impeccable：交付前逐项打磨（每一项都要过一遍）】",
  "1. 排版层级：主标题 / 区块标题 / 正文 / 辅助文字四级清晰；同一层级字号、字重、行高全页统一；禁止标题换行超过 2 行。",
  "2. 间距节奏：用 4/8px 栅格；卡片内边距 ≥ 16px；同组元素间距一致；页面左右边距在断点间连续，不忽宽忽窄。",
  "3. 状态齐全：每个数据区 / 列表 / 表单都必须有「加载 / 空 / 错误 / 成功」四态；按钮有 hover / active / disabled / loading。",
  "4. 交互反馈：点击 100ms 内必须有视觉响应；耗时操作显示进度或骨架屏；危险操作二次确认并默认聚焦「取消」。",
  "5. 对齐与裁切：文字不压线、不溢出容器；图片 object-fit 合理；长文本有省略或换行策略，禁止撑破布局。",
  "6. 动效克制：只保留表达层级与因果的动效；时长 150–300ms；尊重 prefers-reduced-motion；禁止无意义的循环漂浮。",
  "7. 文案一致：同一动作在全站用同一个词；按钮用「动词 + 对象」；错误提示说清「发生了什么 + 怎么修」。",
  "8. 最后一公里：检查 favicon / 页面标题 / 空链接 / console 报错 / 移动端横屏；任一未过都不算交付完成。",
].join("\n");

/** 平台产物约束（单文件、离线、可执行） */
const PLATFORM_RULES = [
  "【四、平台落地约束（高于通用设计建议）】",
  "- H5 产物默认单文件 index.html，必须完全离线可用：禁止 CDN、外链字体、在线图片、外部 JS。",
  "- 触屏元素 ≥ 44px；核心交互禁止只依赖 :hover；所有中文 UTF-8，禁止乱码。",
  "- 需要图片时优先 CSS/Canvas/SVG 现做；用户提供素材时按真实素材排布，不额外加说明文字。",
  "- 视觉方向优先级：用户明确要求 > 当前【界面设计基调】/ UI Cloner 令牌 > 本设计层。",
  "- 冲突处理：配色与风格听设计基调；可访问性、触控、排版、性能、图表底线不可让步。",
].join("\n");

/** 图标系统：零依赖、内联 SVG（不装图标包、不引字体 CDN） */
const ICON_RULES = [
  "【五、图标系统（零依赖 · 内联 SVG）】",
  "- 禁止引入图标 npm 包、iconfont.js、字体 CDN 或任何官方安装包；图标最终必须以内联 <svg> 或本地 sprite 交付，离线可用。",
  "- 默认组合：通用 UI 用 Tabler Icons（MIT），品牌 Logo 用 Simple Icons（CC0）；单页最多 1 套 UI 图标 + 1 套品牌图标，禁止混搭 3 种风格。",
  "- 按场景换源：极简 Web/SaaS → Heroicons 或 Remix Icon；Material/Android → Material Symbols；需要多种粗细 → Phosphor；圆润可爱/儿童 → MingCute；中文语义/国内项目 → Iconfont（只导出 SVG 内联，禁止引它生成的 JS/CSS）。",
  "- 体积策略：≤20 个直接内联；20–100 个做本地 icons.svg sprite（symbol + use）；>100 个仍用 sprite 并按页面拆分，禁止整库引入。",
  "- 统一规范：viewBox=\"0 0 24 24\"；线性图标 stroke-width 固定 1.5 或 2；颜色用 currentColor；尺寸 16/20/24；装饰图标 aria-hidden=\"true\"，语义图标 role=\"img\" + <title>。",
  "- 品牌 Logo 保留品牌原色；UI 图标跟随文字色；禁止用 emoji 充当图标；图标按钮必须有 aria-label。",
].join("\n");

/**
 * Apple Design（HIG）蒸馏版 —— 第七块。
 *
 * 来源：apple-design-skill（BDEfvox，MIT）的 apple-tokens.css + audit.py（WB001–WB015）。
 * 只蒸馏「Web 产物可执行」的硬数值；SwiftUI 平台专属规则不搬（平台不产 Swift）。
 *
 * 用法定位：用户明确要「苹果风 / Apple 式 / iOS 感 / 原生质感 / HIG」时按本节执行；
 * 没点名时作为「高质量基线」参考，与视觉基调冲突时听用户明确要求。
 */
const APPLE_HIG_RULES = [
  "【七、Apple Design（HIG 蒸馏 · 可执行硬数值）】",
  "触发：用户提及苹果风 / Apple 式 / iOS 感 / 原生质感 / HIG；未点名时作高质量基线，与视觉基调冲突听用户。",
  "",
  "1. 字体（系统栈，不引 CDN、不内嵌 SF 字体文件）：",
  '   font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;',
  "   - 正文 17px / 行高 22px（iOS 基准）；紧凑面板可降到 13px / 16px（macOS 密度）。不要用 16px「凑整」当默认正文。",
  "   - 字号阶梯(px)：34 大标题 / 28 标题1 / 22 标题2 / 20 标题3 / 17 标题(600) / 17 正文 / 16 呼出 / 15 副标题 / 13 脚注 / 12 说明1 / 11 说明2。",
  "   - ≥20px 标题用负字距（-0.02em ~ -0.026em）；中文不额外加字距。单行文字用换行/clamp 适配，禁止 transform: scale 缩放。",
  "",
  "2. 间距只走 4px 网格：4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64。禁用 5/7/10/15 这类非网格值。",
  "   页面左右边距 16px（紧凑）或 20px（常规）；正文阅读宽度上限 42rem。",
  "",
  "3. 触控目标 ≥ 44×44px；同界面内不得混用两套尺寸；相邻可点元素间距 ≥ 8px。",
  "",
  "4. 圆角阶梯：6 / 8 / 12 / 20 / 26 / 999(capsule)。主按钮胶囊形用 999px。",
  "   禁止 12–200px 之间的「半圆不圆」硬弧；禁止给整列卡片逐项套 26px 大圆角。",
  "",
  "5. 颜色语义化，禁止裸 hex 散落：",
  "   - 文字层级：主 #000/#FFF、次 rgba(60,60,67,.6)、三级 rgba(60,60,67,.3)、占位同三级。",
  "   - 背景：background #FFF/#000、secondary-background #F2F2F7/#1C1C1E、分隔线 rgba(60,60,67,.29)、填充 rgba(120,120,128,.2)。",
  "   - 强调 tint = system-blue：浅 #0088FF / 深 #0091FF。",
  "   - 蓝底白字必须用填充态 --tint-fill #0A6FE0（#0088FF 配白字仅 3.42:1，过不了 WCAG；#0A6FE0 为 4.75:1）。",
  "   - 状态色(浅/深)：红 #FF383C/#FF4245、橙 #FF8D28/#FF9230、绿 #34C759/#30D158、黄 #FFCC00/#FFD600。",
  "   - 禁用 2025 前旧值：#007AFF、#FF3B30、#FF9500、#5856D6、#AF52DE。",
  "",
  "6. 深色模式必须支持：用 light-dark(浅,深) 双值或 @media (prefers-color-scheme: dark)，并声明 color-scheme: light dark。只做浅色不算完成。",
  "",
  "7. 动效只两档：200ms（quick，悬停/反馈）/ 450ms（base，转场/展开）。缓动用弹簧近似 cubic-bezier(.22,1,.36,1)（smooth）或 cubic-bezier(.34,1.56,.64,1)（snappy）。",
  "   必须写 @media (prefers-reduced-motion: reduce) 兜底；禁止 repeatForever 类装饰动画与 1s 以上循环。",
  "",
  "8. 毛玻璃（Liquid Glass 简化）：backdrop-filter 必须同时写 -webkit-backdrop-filter，并配 @supports not (backdrop-filter: blur(1px)) 实色降级。",
  "   玻璃只用于浮层/工具栏/侧栏等功能层；禁止整页卡片全玻璃化；同一屏玻璃元素 ≤ 4 个。",
  "",
  "9. 可访问性阈值：正文对比度 ≥ 4.5:1；≥18px 或字重 ≥600 的大字 ≥ 3:1。图标按钮必须有 aria-label，装饰图标 aria-hidden=\"true\"。",
  "   禁止 outline:none 而不给 :focus-visible 替代；禁止 user-scalable=no / maximum-scale=1。",
  "",
  "10. 反模式（命中即返工）：",
  "   - 首屏「大标题 + 副标题 + 两个胶囊按钮」的模板 hero；满屏玻璃卡片配紫蓝渐变。",
  "   - 用 emoji 当功能图标；内嵌 SF Pro 字体；使用 U+F8FF 苹果标志字符。",
  "   - viewport-fit=cover 却不处理 env(safe-area-inset-*)。",
  "",
  "交付前自检：可对产物跑平台内置 designAudit（WB001–WB015），高危项清零才算完成。",
].join("\n");

/**
 * 生成注入 System Prompt 的设计智能块。
 * 调用方应先通过 shouldApplyDesignIntelligence 判断，避免给纯后端任务增加 token。
 */
export function designIntelligenceBlock(opts: DesignIntelOptions = {}): string {
  const flavor = opts.flavor ?? "pro";
  const surface =
    opts.surface ?? (opts.language === "html" ? "web" : "desktop");
  const flavorLine =
    flavor === "kid"
      ? "当前为儿童模式：视觉基调沿用马卡龙果冻风，但可访问性、触控尺寸与反 AI 味规则仍全部生效。"
      : flavor === "dev"
        ? "当前为开发者模式：视觉保持极简克制，把预算留给功能，但质量门禁仍全部生效。"
        : "当前为专业模式：视觉可按当前设计基调发挥，但反 AI 味与质量门禁全部生效。";

  return [
    "【UI 设计智能层 · Taste Skill 2.5 + UI UX Pro Max + Impeccable + Apple HIG（平台内置 · 已自动生效）】",
    "触发口径：只要需求涉及界面 / 用户可见产物 / 设计要求，本层自动生效，无需用户点名 Apple 或要求「做设计」；纯控制台/算法任务不注入。",
    flavorLine,
    "",
    TASTE_RULES,
    "",
    PRO_MAX_RULES,
    "",
    IMPECCABLE_RULES,
    "",
    APPLE_HIG_RULES,
    surface === "desktop" ? `\n${DESKTOP_RULES}` : "",
    "",
    PLATFORM_RULES,
    "",
    ICON_RULES,
  ]
    .filter(Boolean)
    .join("\n");
}
