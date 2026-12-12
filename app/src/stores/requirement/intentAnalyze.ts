/**
 * 统一意图分析（requirement 子模块，P2-10 第四步）：
 * 3 模式（儿童/专业/开发者）共享一份意图识别逻辑，只在「分派」环节按模式分叉。
 * 纯函数 + 可测 + 零副作用，不调 async、不碰 store、不调 API。
 *
 * 依赖：execution.ts（classifyExecutionMode / explainExecutionMode）+ constants.ts（交付词正则）。
 */
import { classifyExecutionMode, explainExecutionMode } from "./execution";
import {
  MOBILE_INTENT_RE,
  BOARD_ROUTE_RE,
  IMAGE_INTENT_RE,
  REPLICATE_INTENT_RE,
} from "./constants";
export interface WebTargetPick {
  target: string;
  /** 给用户看的 [Router] 提示文案 */
  msg: string;
  /** 命中的意图词 */
  words: string[];
}

/**
 * 🧠 V8.5 统一意图分析入口 —— 3 模式（儿童/专业/开发者）共享一份意图识别逻辑，
 * 只在"分派"环节按模式分叉。返回结构化分析结果：mode（执行通道）+ skill（技能）+ reason（命中解释）。
 *
 * 优先级瀑布（短路返回）：
 *   L1 OS 硬拦 → L2 网页 AI 硬拦 → L3 技术栈硬锁 → L4 交付形态 → L5 兜底 cpp_console
 *
 * 纯函数 + 可测 + 零副作用，不调 async、不碰 store、不调 API。
 */
export type DispatchedMode = "web" | "developer" | "hybrid";

export interface IntentAnalysis {
  /** 执行通道：web（网页 AI 托管）/ developer（开发者模式直连）/ hybrid（混合） */
  mode: DispatchedMode;
  /** 建议挂载的技能 name（为空表示无匹配） */
  skill: string;
  /** 中文解释，给用户看日志 */
  reason: string;
  /** 优先级层 L1~L5 */
  layer: string;
  /** 命中的关键词（给调试用） */
  matched: string[];
}

const WEB_AI_HARD_RE = /(用千问|用豆包|用deepseek|用通义|找网页ai|网页ai|浏览器帮我|在网页里)/i;
const QT_INTENT_RE = /\b(qt6?|qt\s*quick|qml)\b/i;
// C++ / C# 末尾是符号，不能用 \b 收尾（\b 在 "+" 与非单词字符之间不成立）。
const CPP_INTENT_RE = /(c\+\+|csharp|c#|g\+\+|win32|mfc|atl|(?<![a-z])cpp(?![a-z]))/i;
const PY_INTENT_RE = /\b(python|\.py\b|pip|pandas|numpy|tensorflow|pytorch)\b|爬虫|pyqt|pyside|pygame/i;
// 库名常带版本号（PyQt5 / PySide6），末尾 \b 在「字母→数字」之间不成立，必须允许数字后缀。
const PY_GUI_INTENT_RE = /\b(pyqt\d*|pyside\d*|pygame\d*|tkinter|wxpython|kivy)\b/i;
const HTML_CODE_INTENT_RE =
  /\b(html|css|javascript|typescript|react|vue|svelte|tailwind|node\.?js)\b|网页|前端|网站|官网|主页|落地页|着陆页|博客|商城|h5/i;

/**
 * 3 模式统一意图分析（纯函数）。
 * @param text 用户原始需求
 * @param available 可用技能列表（技能路由需要知道"有没有装"）
 * @returns 结构化分析结果
 */
function analyzeIntentBase(text: string, available: string[]): IntentAnalysis {
  const t = text.trim();
  if (!t) {
    return { mode: "web", skill: "", reason: "空需求，默认 web", layer: "L0", matched: [] };
  }
  const matched: string[] = [];
  const has = (name: string) => available.includes(name);
  const mode = classifyExecutionMode(t); // "web" | "desktop" | "hybrid"

  // ── L1 OS 硬拦（desktop + 不是 hybrid） ──
  if (mode === "desktop") {
    const reason = explainExecutionMode("desktop", t);
    return { mode: "developer", skill: "", reason, layer: "L1 OS硬拦", matched };
  }
  // ── L2 网页 AI 硬拦 ──
  if (WEB_AI_HARD_RE.test(t)) {
    matched.push(...(t.match(WEB_AI_HARD_RE) ?? []));
    return {
      mode: "web",
      skill: "",
      reason: "用户明确要求网页 AI 通道",
      layer: "L2 网页AI硬拦",
      matched,
    };
  }
  // ── L3 技术栈硬锁（Qt / C++ / Python） ──
  if (QT_INTENT_RE.test(t)) {
    matched.push(...(t.match(QT_INTENT_RE) ?? []));
    return {
      mode: "web", // Qt 3D 用网页 AI 生成 HTML → web_exe 套壳 .exe
      skill: has("cpp_qt") ? "cpp_qt" : has("cpp_gui") ? "cpp_gui" : "",
      reason: "Qt 框架特征（桌面原生 GUI + 3D 都能画）",
      layer: "L3 技术栈",
      matched,
    };
  }
  if (CPP_INTENT_RE.test(t)) {
    matched.push(...(t.match(CPP_INTENT_RE) ?? []));
    const target =
      /(控制台|黑框|console)/i.test(t) && has("cpp_console")
        ? "cpp_console"
        : has("cpp_gui")
          ? "cpp_gui"
          : has("cpp_console")
            ? "cpp_console"
            : "";
    return {
      mode: "developer", // C++ 必须本地编译
      skill: target,
      reason: "点名 C++ 语言",
      layer: "L3 技术栈",
      matched,
    };
  }
  if (PY_INTENT_RE.test(t)) {
    matched.push(...(t.match(PY_INTENT_RE) ?? []));
    const target =
      PY_GUI_INTENT_RE.test(t) && has("python_gui")
        ? "python_gui"
        : has("python")
          ? "python"
          : "";
    return {
      mode: "developer", // Python PyInstaller 打包 .exe 必须本地
      skill: target,
      reason: "点名 Python 语言",
      layer: "L3 技术栈",
      matched,
    };
  }

  // ── L4 领域语义（点名领域 + 隐含技术栈 → 优先级高于 L5 交付形态里的视觉词） ──
  // 🔧 V8.5 知识技能：书籍/文档 → Agent Skill（book-to-skill）
  // 识别「把这本书/这份 PDF 变成技能/知识库」这类诉求，路由到知识通道，
  // 绝不让它掉进代码生成（否则会去编译一本 Markdown）。
  const BOOK_SKILL_RE =
    /(book.?to.?skill|把.{0,12}(书|书籍|电子书|pdf|epub|文档|资料|论文).{0,12}(变成|转成|做成|整理成|生成|变为).{0,8}(技能|skill|知识库)|拆书|书籍.{0,6}(技能|知识库)|文档.{0,6}(技能|知识库))/i;
  if (BOOK_SKILL_RE.test(t) && has("book_to_skill")) {
    matched.push(...(t.match(BOOK_SKILL_RE) ?? []));
    return {
      mode: "developer",
      skill: "book_to_skill",
      reason: "书籍/文档 → Agent Skill 转换（知识通道，不编译）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 🔧 V9.6 文档交付：PPT / 演示文稿 → ppt_maker（本机 WPS COM，生成可编辑 pptx）
  // 为什么必须在这里拦一手：真机实测「做个汇报PPT」会掉进 L5 兜底的 mobile_web，
  // 被当成 H5 网页去出码，或者进网页 AI → g++ 的代码链路（PPT 根本不是代码任务）。
  // 交付物是 .pptx 文档 ⇒ 只能走本机 COM 落盘，与 book_to_skill 同属「文档通道」。
  const PPT_MAKER_RE =
    /(ppt|pptx|幻灯片|演示文稿|演示稿|汇报材料|路演稿|答辩稿|述职报告|培训课件|项目复盘|客户方案|powerpoint)/i;
  const PPT_MAKER_NEG_RE =
    /(ppt播放器|ppt解析|ppt插件|读取ppt|解析ppt|批量提取|批量导出ppt|ppt转图片脚本|播放器)/i;
  if (PPT_MAKER_RE.test(t) && !PPT_MAKER_NEG_RE.test(t) && has("ppt_maker")) {
    matched.push(...(t.match(PPT_MAKER_RE) ?? []));
    return {
      mode: "developer",
      skill: "ppt_maker",
      reason: "文档交付：PPT 演示文稿（本机 WPS COM 生成可编辑 pptx，先判场景再拆页）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 🔧 V8.5 新增：运维部署 / 数据分析 / 游戏服务端
  // 纯运维操作（部署网关/端口）已经被 L1 OS 硬拦 → mode=developer。
  // 这里只处理"写代码来做领域事"的情况：用户说"写个守护进程 exe" → 命中 cpp；
  // "写个数据分析脚本" → 命中 python（即使没点名 Python）；
  // "写个游戏匹配服务器" → 命中 cpp_console。
  const OPS_DEPLOY_CODE_RE =
    /(守护进程|后台服务|daemon|反向代理|中间件|网关.*实现|服务器.*exe|服务端.*程序)/i;
  const DATA_ANALYSIS_RE =
    /(数据分析|数据清洗|数据挖掘|BI\b|统计分析|可视化图表|jupyter|数据报表|数据建模|机器学习|深度学习|pandas|numpy|scipy|sklearn|scikit)/i;
  const GAME_SERVER_RE =
    /(游戏服务器|游戏服务端|房间服务器|匹配服务器|游戏网关|MMO|MOBA|Netty|KCP|游戏后端|联机游戏.*后端)/i;

  // 运维部署（代码类）→ cpp_console（守护进程/服务端天然 C++）
  if (OPS_DEPLOY_CODE_RE.test(t)) {
    matched.push(...(t.match(OPS_DEPLOY_CODE_RE) ?? []));
    const target =
      has("cpp_console") ? "cpp_console" : has("cpp_gui") ? "cpp_gui" : "";
    if (target) {
      return {
        mode: "developer",
        skill: target,
        reason: "运维部署领域（守护进程/服务端 → C++ 控制台）",
        layer: "L4 领域语义",
        matched,
      };
    }
  }
  // 数据分析 → python_gui（带界面）或 python（纯脚本）
  if (DATA_ANALYSIS_RE.test(t)) {
    matched.push(...(t.match(DATA_ANALYSIS_RE) ?? []));
    // 带界面/BI/可视化图表 → python_gui；纯分析 → python
    const wantGui = /(BI\b|可视化|图表|看板|界面|桌面应用|GUI|Jupyter)/i.test(t);
    const target =
      wantGui && has("python_gui")
        ? "python_gui"
        : has("python")
          ? "python"
          : "";
    if (target) {
      return {
        mode: "developer", // Python 打包 .exe 必须本地
        skill: target,
        reason: `数据分析领域（${wantGui ? "带 GUI → python_gui" : "脚本 → python"}）`,
        layer: "L4 领域语义",
        matched,
      };
    }
  }
  // 游戏服务端 → cpp_console（高频低延迟天然 C++）
  if (GAME_SERVER_RE.test(t)) {
    matched.push(...(t.match(GAME_SERVER_RE) ?? []));
    const target =
      has("cpp_console") ? "cpp_console" : has("cpp_gui") ? "cpp_gui" : "";
    if (target) {
      return {
        mode: "developer",
        skill: target,
        reason: "游戏服务端领域（高频低延迟 → C++ 控制台）",
        layer: "L4 领域语义",
        matched,
      };
    }
  }

  // 🔧 V8.5 新增领域：区块链/Web3、Go 微服务后端、嵌入式物联网
  // 高星 GitHub 模板已内置到 skills.rs（rust_web3.md / go_backend.md / embedded_c.md）
  const BLOCKCHAIN_WEB3_RE =
    /(区块链|web3|defi|智能合约|以太坊|solidity|solana|polygon|zk-?rollup|跨链|锚定币|稳定币|gas费|合约部署|foundry|anchor|evm)/i;
  // 中文词尾不能用 \b 收尾（CJK 在 JS 里算非单词字符，\b 会失效）。
  const GO_MICROSERVICE_RE =
    /(go\s*(backend|服务端|后端|微服务|api|接口))|(gin\.|fiber\.|gRPC|go-?zero|protobuf|go\.mod|golang)/i;
  const EMBEDDED_IOT_RE =
    /(嵌入式|物联网|stm32|esp32|arduino|freeRTOS|cmsis|平台io|platformio|固件|烧录|交叉编译|arm-?none-?eabi|硬件驱动|外设)/i;

  // 区块链/Web3 → rust_web3（有 Rust skill）或 cpp_console（无 Rust skill 兜底）
  if (BLOCKCHAIN_WEB3_RE.test(t)) {
    matched.push(...(t.match(BLOCKCHAIN_WEB3_RE) ?? []));
    const target = has("rust_web3") ? "rust_web3" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "rust_web3"
        ? "区块链/Web3 领域（→ rust_web3，Foundry + Solidity + Rust）"
        : "区块链/Web3 领域（rust_web3 未启用，兜底 cpp_console；建议装 Rust）",
      layer: "L4 领域语义",
      matched,
    };
  }
  // Go 微服务后端 → go_backend（有 Go skill）或 cpp_console（兜底）
  if (GO_MICROSERVICE_RE.test(t)) {
    matched.push(...(t.match(GO_MICROSERVICE_RE) ?? []));
    const target = has("go_backend") ? "go_backend" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "go_backend"
        ? "Go 微服务后端领域（→ go_backend，gin/fiber/go-zero）"
        : "Go 微服务后端领域（go_backend 未启用，兜底 cpp_console；建议装 Go）",
      layer: "L4 领域语义",
      matched,
    };
  }
  // 嵌入式物联网 → embedded_c（有 C skill）或 cpp_console（兜底）
  if (EMBEDDED_IOT_RE.test(t)) {
    matched.push(...(t.match(EMBEDDED_IOT_RE) ?? []));
    const target = has("embedded_c") ? "embedded_c" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "embedded_c"
        ? "嵌入式/物联网领域（→ embedded_c，STM32/ESP32/Zephyr）"
        : "嵌入式/物联网领域（embedded_c 未启用，兜底 cpp_console；建议装 ARM 交叉编译工具链）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // ── L5 交付形态路由（resolveWebTarget 已只匹配交付词） ──
  const webTarget = resolveWebTarget(t, available);
  if (webTarget) {
    return {
      mode: "web",
      skill: webTarget.target,
      reason: webTarget.msg.replace(/^\[Router\]\s*/, ""),
      layer: "L4 交付形态",
      matched: webTarget.words,
    };
  }
  // 点名前端代码栈 → 也该走 mobile_web
  if (HTML_CODE_INTENT_RE.test(t)) {
    matched.push(...(t.match(HTML_CODE_INTENT_RE) ?? []));
    const target = has("mobile_web") ? "mobile_web" : has("web_exe") ? "web_exe" : "";
    return {
      mode: "web",
      skill: target,
      reason: "点名前端技术栈（HTML/CSS/JS/React/Vue…）",
      layer: "L4 前端技术栈",
      matched,
    };
  }
  // ── L4.5 高频领域词（V8.5.1：把「小程序 / 管理系统 / 报表图表 / 海报 / 算法 / SQL / 修 bug」
  //    这批日常需求从 L5 兜底里救出来；此前它们全部落到 cpp_console，网页需求被当成 C++ 控制台）──
  const MINIAPP_RE = /(小程序|微信小程序|支付宝小程序|抖音小程序|快应用|公众号|公众号页面)/i;
  if (MINIAPP_RE.test(t)) {
    matched.push(...(t.match(MINIAPP_RE) ?? []));
    const target = has("mobile_web") ? "mobile_web" : has("web_exe") ? "web_exe" : "";
    return {
      mode: "web",
      skill: target,
      reason: "小程序类需求 → 先产出可运行的 H5（同一份代码可套壳 APK / 小程序 WebView）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const ADMIN_SYSTEM_RE =
    /(管理系统|后台管理|管理后台|后台系统|考勤|人事|库存|订单管理|工单|台账|会员管理|crm|erp|oa系统|预约|挂号|叫号|点单|订餐|记账|点餐|排班)/i;
  if (ADMIN_SYSTEM_RE.test(t)) {
    matched.push(...(t.match(ADMIN_SYSTEM_RE) ?? []));
    const board = /(大屏|看板|驾驶舱|仪表盘|dashboard)/i.test(t);
    const target = board
      ? has("bigdata_dashboard")
        ? "bigdata_dashboard"
        : has("mobile_web")
          ? "mobile_web"
          : ""
      : has("mobile_web")
        ? "mobile_web"
        : has("web_exe")
          ? "web_exe"
          : "";
    return {
      mode: "web",
      skill: target,
      reason: board ? "业务系统 + 看板形态 → 桌面大屏套壳" : "业务系统 / 管理类需求 → H5 套壳（不再落控制台）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const REPORT_CHART_RE = /(报表|经营报表|统计表|周报|月报|数据图表|可视化图表|图表|统计图|曲线图)/i;
  if (REPORT_CHART_RE.test(t)) {
    matched.push(...(t.match(REPORT_CHART_RE) ?? []));
    const board = /(大屏|看板|驾驶舱|仪表盘|dashboard|可视化)/i.test(t);
    const target = board
      ? has("bigdata_dashboard")
        ? "bigdata_dashboard"
        : has("mobile_web")
          ? "mobile_web"
          : ""
      : has("mobile_web")
        ? "mobile_web"
        : "";
    return {
      mode: "web",
      skill: target,
      reason: board ? "报表 / 可视化需求 → 桌面大屏" : "报表 / 图表需求 → H5 页面（可打印可投屏）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const LOGO_RE = /(logo|标志|商标|字标|图标设计|品牌标志|品牌logo|标识)/i;
  const NON_LOGO_VISUAL =
    /(海报|易拉宝|宣传单|宣传图|主视觉|banner|横幅|名片|菜单|价目表|证书|请柬|邀请函|展架|展板|长图|封面图|朋友圈图)/i;
  if (LOGO_RE.test(t) && !NON_LOGO_VISUAL.test(t) && has("logo_design")) {
    matched.push(...(t.match(LOGO_RE) ?? []));
    return {
      mode: "web",
      skill: "logo_design",
      reason: "品牌标志 / Logo 设计 → 纯矢量 SVG 四套变体 + 预览页（不走海报版式）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const POSTER_VISUAL_RE = /(海报|易拉宝|宣传单|宣传图|banner|封面图|朋友圈图|logo|图标|插画|配图|主视觉|kv|名片|菜单|价目表|证书|请柬|邀请函|展架|展板|长图)/i;
  if (POSTER_VISUAL_RE.test(t)) {
    matched.push(...(t.match(POSTER_VISUAL_RE) ?? []));
    // V9.6：优先走内置「海报/视觉设计」技能（本机排版出 A4 印刷级单文件成品），
    // 不再落到 mobile_web 去出码。没装该技能才退回 web 侧技能兜底。
    const target = has("poster_design")
      ? "poster_design"
      : has("mobile_web")
        ? "mobile_web"
        : has("web_exe")
          ? "web_exe"
          : "";
    return {
      mode: "web",
      skill: target,
      reason: "平面 / 视觉设计类需求 → 出 A4 印刷级单文件海报（内联矢量、可打印可导出 PDF）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const ALGO_RE = /(算法|排序|查找|动态规划|数据结构|链表|二叉树|图论|leetcode|刷题|贪心|递归|dfs|bfs|哈希表|红黑树)/i;  if (ALGO_RE.test(t)) {
    matched.push(...(t.match(ALGO_RE) ?? []));
    const target = has("cpp_console") ? "cpp_console" : has("cpp_console_utf8") ? "cpp_console_utf8" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "算法 / 数据结构问题 → C++ 控制台（可编译可验证）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const SQL_RE = /(sql|联表|建表|索引优化|查询语句|数据库语句|存储过程|视图)/i;
  if (SQL_RE.test(t)) {
    matched.push(...(t.match(SQL_RE) ?? []));
    const target = has("python") ? "python" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "数据库 / SQL 需求 → Python 脚本（可连库执行、便于验证）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const BUG_FIX_RE = /(修一下|修复|报错|崩溃|越界|闪退|异常|bug|bugly|运行不起来|跑不起来|编译失败)/i;  if (BUG_FIX_RE.test(t)) {
    matched.push(...(t.match(BUG_FIX_RE) ?? []));
    const webish = /(网页|页面|前端|h5|小程序|界面|样式|css|浏览器)/i.test(t);
    const target = webish
      ? has("mobile_web")
        ? "mobile_web"
        : ""
      : has("cpp_console")
        ? "cpp_console"
        : has("python")
          ? "python"
          : "";
    return {
      mode: webish ? "web" : "developer",
      skill: target,
      reason: webish ? "网页侧缺陷修复 → 沿用 H5 链路" : "运行期缺陷（崩溃 / 越界 / 报错）→ 本机调试链路",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 桌面本地工具（非网页）：托盘 / 小工具 / WinForm 类诉求走 Win32 原生 GUI
  const DESKTOP_APP_RE = /(桌面小工具|桌面工具|托盘|winform|wpf|win32|系统工具|本地小工具|桌面程序|桌面软件)/i;
  if (DESKTOP_APP_RE.test(t)) {
    matched.push(...(t.match(DESKTOP_APP_RE) ?? []));
    const target = has("cpp_gui") ? "cpp_gui" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "桌面本地工具 → Win32 原生 GUI（不套浏览器壳）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // ── L5 兜底（按 mode 分流，V8.5.1 修复：web 模式绝不再回落 cpp_console）──
  // 走到这里说明上面所有专项特征都没命中。mode 恒为 web（让网页 AI 出 HTML → 套壳），
  // 因此技能也必须是 web 侧产物：大屏词 → bigdata_dashboard，其余 → mobile_web。
  // 历史 Bug：这里曾回落 cpp_console，导致「做个医院预约挂号系统」被当成 C++ 控制台实现。
  const fallbackBoard = /(大屏|看板|仪表盘|驾驶舱|可视化|dashboard)/i.test(t);
  const webFallback = fallbackBoard
    ? has("bigdata_dashboard")
      ? "bigdata_dashboard"
      : has("mobile_web")
        ? "mobile_web"
        : ""
    : has("mobile_web")
      ? "mobile_web"
      : has("web_exe")
        ? "web_exe"
        : "";
  return {
    mode: "web",
    skill: webFallback,
    reason: webFallback
      ? `未命中专项特征，web 模式兜底 ${webFallback}（H5 Web 套壳，不再回落控制台 C++）`
      : "未命中专项特征，且没有可用的 web 技能（请检查技能包安装）",
    layer: "L5 兜底",
    matched,
  };
}

/**
 * 3 模式统一意图分析入口（含 hybrid 收口）。
 *
 * 基础路由只区分「web / developer」；但只要需求同时含代码生成与 OS 操作，
 * `classifyExecutionMode` 会判 hybrid —— 这类任务必须在开发者模式里执行
 * （本地 tool loop 既能写码编译，又能经 computer_use 审批后真实操作键鼠），
 * 不能静默丢给网页 AI（网页 AI 碰不到真实电脑）。
 *
 * 因此这里统一把基础结果里的 mode 改写为 hybrid，同时保留基础路由选出的技能，
 * 让上层「先按技能准备代码，再叠加桌面能力」。
 */
export function analyzeIntent(text: string, available: string[]): IntentAnalysis {
  const base = analyzeIntentBase(text, available);
  // 纯 OS 操作已由 L1 返回 developer，不重复改写
  if (base.layer.startsWith("L1")) return base;
  if (classifyExecutionMode(text) !== "hybrid") return base;
  return {
    ...base,
    mode: "hybrid",
    reason: `混合任务（代码 + OS 操作）：${base.reason}`,
  };
}

/**
 * 网页类需求的产物目标解析（发送前，零延迟）：
 * - 明确移动端（手机/安卓/App/apk）→ mobile_web（html_apk → 安卓 APK）；
 * - 桌面大屏/看板/可视化/H5 → bigdata_dashboard（web_exe → Windows 桌面 .exe），
 *   大屏需求绝不静默落回移动端技能，防止「抓到大屏却打包成 APK」；
 * - 未命中（通用视觉需求）→ 由调用方按「桌面优先」兜底。
 */
export function resolveWebTarget(requirement: string, available: string[]): WebTargetPick | null {
  const has = (n: string) => available.includes(n);
  const mobile = requirement.match(MOBILE_INTENT_RE);
  const board = requirement.match(BOARD_ROUTE_RE);
  // 「网页 / H5 / 可视化」是弱信号：游戏、官网、落地页、博客等通用网页需求
  // 不能被误判成数据大屏（实测：「3D 迷宫游戏网页」曾路由到 bigdata_dashboard）。
  const strongBoard =
    /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板)/i;
  const genericSite =
    /(游戏|小游戏|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|3d|2d|官网|落地页|着陆页|博客|作品集|个人主页|商城|电商|截图|图片|这张图|界面图|照片|复刻|仿制|照着|照这个|参考这个|一模一样)/i;
  // 【图片复刻铁律】带上图片 + 复刻/照着做 的诉求，产物必然是「看得到的界面」，
  // 一律锁 H5 Web 套壳（.exe / APK），绝不允许落回控制台 C++（历史 Bug：丢图 → 写 C++）。
  if (IMAGE_INTENT_RE.test(requirement) && REPLICATE_INTENT_RE.test(requirement)) {
    if (has("mobile_web")) {
      return {
        target: "mobile_web",
        msg: "[Router] 检测到「按图复刻」需求，已锁定 H5 界面产物（不落控制台程序）。",
        words: ["复刻"],
      };
    }
  }
  // 通用网页 / 游戏 / 3D：只要是「看的界面」就不是大屏，按 H5 Web 套壳走（不再要求先命中「大屏」）
  if (!strongBoard.test(requirement) && genericSite.test(requirement)) {
    if (has("mobile_web")) {
      return {
        target: "mobile_web",
        msg: "[Router] 检测到通用网页/游戏/视觉复刻需求，使用 H5 Web 套壳引擎（非数据大屏）。",
        words: [board?.[0] ?? genericSite.exec(requirement)?.[0] ?? "网页"],
      };
    }
  }
  if (mobile && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到移动端需求，已为您切换至 H5 移动端打包引擎（安卓 APK）。",
      words: [mobile[0]],
    };
  }
  if (board && has("bigdata_dashboard")) {
    return {
      target: "bigdata_dashboard",
      msg: "[Router] 检测到网页大屏需求，已自动为您切换至桌面端 Web 套壳编译引擎。",
      words: [board[0]],
    };
  }
  if (board && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到网页大屏需求，但本机未安装「大数据大屏」桌面技能，暂用移动端 H5 技能（产物为 APK，建议安装大屏技能）。",
      words: [board[0]],
    };
  }
  return null;
}
