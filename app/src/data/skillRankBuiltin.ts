// Skill 天梯热榜 · 随包内置榜单（离线可用）
//
// 为什么需要它：
//   天梯原设计是「前端拉官方 skill-rank.json 渲染」，但官方源历史上从未真正上线
//   （gitee 404 / raw.githubusercontent 直连不通），兜底依赖的「技能仓库搜索」也失效
//   （Gitee 搜索 API 恒返回 []，GitHub API 不通），导致整个 Tab 必然红字报错。
//
// 现在的三层策略（见 stores/skillRank.ts）：
//   ① 内置榜单（本文件）—— 随包发布，零网络依赖，打开即渲染，任何情况都不空不报错；
//   ② 官方源覆盖 —— 后台拉 skill-rank.json，成功即覆盖并标注来源与更新时间；
//   ③ 全失败 —— 保留内置榜单，只给一条浅色提示，绝不标红。
//
// 榜单内容必须真实：内置条目全部对应安装包里真实存在的 9 个内置技能 + 6 个内置插件，
// 不写虚构的 star / 下载量（内置条目拿不到这些数据，一律 0，UI 侧不显示）。
import type { RankSkill } from "../stores/skillRank";

/** 内置榜单版本号：改榜单内容时 +1，仅用于展示「内置榜 vX」 */
export const BUILTIN_RANK_VERSION = 1;

/** 官方维护方（内置条目统一署名） */
const AUTHOR = "WebToExe 官方";

/** 内置技能榜（对应 skills.rs 的 BUILTIN_SKILLS，安装包自带不可卸载） */
const BUILTIN_SKILLS: RankSkill[] = [
  {
    rank: 1,
    name: "大数据看板 / 可视化大屏",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "bigdata_dashboard",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "一句话生成看板、大屏、数据可视化页面，自动套壳成 Windows 桌面 .exe。",
    icon: "📊",
  },
  {
    rank: 2,
    name: "手机端 H5 界面",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "mobile_web",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "面向手机屏幕的响应式 H5，可直连手机遥控预览，也能打包成 APK。",
    icon: "📱",
  },
  {
    rank: 3,
    name: "儿童游戏界面",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "kid_game_ui",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "大按钮、高对比、无广告的儿童模式游戏界面，儿童模式专用视觉规范。",
    icon: "🧸",
  },
  {
    rank: 4,
    name: "C++ 界面视觉美化",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "cpp_gui_beautifier",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "给 Win32 原生窗口加圆角、渐变、抗锯齿与统一的现代配色，告别 90 年代灰框。",
    icon: "🎨",
  },
  {
    rank: 5,
    name: "C++ Win32 图形界面",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "cpp_gui",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "纯 Win32 API 写桌面 GUI，零第三方依赖，编译即出单文件 .exe。",
    icon: "🪟",
  },
  {
    rank: 6,
    name: "C++ 控制台防乱码",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "cpp_console_utf8",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "专治中文乱码与秒退：自动切 UTF-8 控制台代码页（SetConsoleOutputCP）、UTF-8 双阶段编译、结束前等待。",
    icon: "🔤",
  },
  {
    rank: 7,
    name: "C++ 纯控制台程序",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "cpp_console",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "MinGW g++ 13.2 的标准 C++17 控制台程序，禁止 GUI 库、严禁秒退。",
    icon: "⌨️",
  },
  {
    rank: 8,
    name: "C++ Qt6 桌面应用",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "cpp_qt",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "Qt6 Widgets 桌面程序，信号槽 + 布局管理器，配 MinGW 工具链一键构建。",
    icon: "🅀",
  },
  {
    rank: 9,
    name: "Python 脚本",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "python",
    source: "builtin",
    kind: "skill",
    stars: 0,
    downloads: 0,
    desc: "Python 3 脚本开发与运行，依赖自动检测，适合爬虫、批处理与自动化。",
    icon: "🐍",
  },
];

/** 内置插件榜（对应 commands/plugins.rs 的 BUILTIN_PLUGINS，压测插件不上榜） */
const BUILTIN_PLUGINS: RankSkill[] = [
  {
    rank: 10,
    name: "ToolKnit 在线工具箱",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "web-tool-toolknit",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "97 个在线小工具 / 10 大分类：PDF、图片、视频、音频、文本、计算、时间。",
    icon: "🧰",
  },
  {
    rank: 11,
    name: "本地大模型 Ollama Provider",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "provider-ollama",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "把本机 Ollama（默认 127.0.0.1:11434）接进模型池，离线也能跑本地大模型。",
    icon: "🦙",
  },
  {
    rank: 12,
    name: "网页 RPA 白嫖通道",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "provider-web-rpa",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "零 API Key 兜底 Provider：通过嵌入式网页 AI 抓回复，API 全挂时救急。",
    icon: "🕸️",
  },
  {
    rank: 13,
    name: "界面换肤大师（Gourmet UI）",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "skill-gourmet-ui",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "纯 Markdown 技能包：给生成出来的界面统一换配色、圆角与阴影层次。",
    icon: "✨",
  },
  {
    rank: 14,
    name: "Win32 圆角窗口检查 Linter",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "linter-win32",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "扫描生成的 C++ 代码，缺 CreateRoundRectRgn 就直接指出，避免方角窗口。",
    icon: "🧪",
  },
  {
    rank: 15,
    name: "最小 Toolchain 示例",
    author: AUTHOR,
    owner: "WebToExe",
    repo: "toolchain-minimal",
    source: "builtin",
    kind: "plugin",
    stars: 0,
    downloads: 0,
    desc: "演示如何返回结构化编译参数，自建工具链插件的起点模板。",
    icon: "🔧",
  },
];

/** 内置榜单全量（已按 rank 升序） */
export const BUILTIN_RANK: RankSkill[] = [...BUILTIN_SKILLS, ...BUILTIN_PLUGINS].sort(
  (a, b) => a.rank - b.rank,
);
