// 交付路由契约 DRC（V9.0 · 地基第一块）
//
// 它补的是 intentContract 没管住的那一层：**载体（carrier）与数据真实性**。
// 2026-11-24 真机翻车：要"数据大屏看板"，产物却是 src/main.cpp（Win32 GDI 硬编码
// 12 个月假数据）并成功出 大屏.exe，验收只校"窗口驻留"就判通过。
//
// 根因不是模型笨，是"形态"和"载体"被混为一谈：
//   - 大屏 = 桌面 .exe 是「交付形态」（web_exe 套壳），没问题；
//   - 但套壳里应该是 HTML，实际塞进了 C++ 源码 → 载体错了；
//   - 构建层"磁盘源码是唯一真相"又把错误合法化（声明 web_exe 却只有 .cpp → 自动改走 cpp17）；
//   - 验收只查图标/背景/圆角/字体，不查载体、不查数据来源。
//
// 本模块全部纯函数、$0、可复现，只产出"该走什么载体 / 有没有违规"，不碰 IO、不调 LLM。

import { buildIntentContract, type IntentContract } from "./intentContract";

/** 载体：真正决定"编译成什么"的源码类别（形态独立于载体） */
export type Carrier = "html" | "cpp" | "python" | "unknown";

/** 数据真实性策略 */
export type DataSourcePolicy = "real_required" | "mock_allowed" | "none";

export interface DeliverySpec {
  /** 交付形态（复用 intentContract 判定） */
  deliverable: IntentContract["deliverable"];
  /** 语言（原样透传） */
  language: string;
  /** 载体决策结果 */
  carrier: Carrier;
  /** 数据真实性要求 */
  dataSource: DataSourcePolicy;
  /** 决策依据（人话，进日志与失败说明） */
  reason: string;
}

/** 载体 / 数据违规 */
export interface CarrierViolation {
  code: "CARRIER_MISMATCH" | "DATA_FAKE" | "FALSE_SUMMARY";
  desc: string;
  detail?: string;
}

/**
 * 决定载体。核心规则：**原文形态优先于语言惯性**。
 * 大屏 / 看板 / 网页 / H5 默认载体 = html（web_exe 套壳），
 * 只有用户明确点名 C++/Python/Qt/Win32/原生/桌面程序 才允许 native 载体。
 *
 * 注意：不依赖 intentContract.detectDeliverable 的返回值——那里"先判语言、后判题材"
 * 会让「大屏 + 残留 cpp」被短路成 console（2026-11-24 真机复现），所以这里直接看原文。
 */
export function decideCarrier(contract: IntentContract): Carrier {
  const text = contract.goal ?? "";
  const lang = (contract.language ?? "").toLowerCase();
  const boardish = /(大屏|看板|驾驶舱|仪表盘|数据可视化|可视化|报表|bi\s*看板)/i.test(text);
  const webish = /(网页|h5|前端|html|落地页|网站|站点|页面|首页|官网|门户|后台|管理系统|游戏)/i.test(text);
  const explicitNative = /(c\+\+|cpp|c语言|qt|win32|原生|控制台|桌面程序|桌面应用|mfc|delphi)/i.test(text);

  // ① 用户点名原生语言：语言归属优先。纯 C++ 控制台/GUI 绝不能被 web_exe 套壳，
  //    哪怕技能状态残留成 html（2026-11-26 打地鼠真机：html 惯性把 cpp 需求也套了壳）。
  if (explicitNative) return /python/i.test(text) ? "python" : "cpp";
  if (lang === "python") return "python";
  // ② 大屏 / 网页类：载体一律 html（原文形态优先于语言惯性）
  if (boardish || webish) return "html";
  if (lang === "html") return "html";
  if (lang === "cpp") return "cpp";
  return "unknown";
}

/** 数据真实性：大屏/看板/报表类，只要没明确允许示例数据，就按"必须真实数据源"卡 */
export function decideDataSource(contract: IntentContract): DataSourcePolicy {
  const text = (contract.goal ?? "") + " " + (contract.hardRequirements ?? []).join(" ");
  const needsData = /(大屏|看板|报表|驾驶舱|数据可视化|图表|统计)/i.test(text);
  if (!needsData) return "none";
  const mockAllowed = /(示例数据|假数据|演示数据|mock|测试数据|占位数据)/i.test(text);
  return mockAllowed ? "mock_allowed" : "real_required";
}

/** 汇总成一份可贯穿全链的交付契约 */
export function buildDeliverySpec(text: string, ctx: { language?: string; uiType?: string } = {}): DeliverySpec {
  const contract = buildIntentContract(text, ctx);
  const carrier = decideCarrier(contract);
  const dataSource = decideDataSource(contract);
  // deliverable 兜底：detectDeliverable 已修复语言短路（大屏/网页 → web 载体），
  // 这里按原文形态再兜一层，保证下游读到的形态与载体自洽（大屏的 deliverable 是 web，形态是 dashboard）。
  const raw = (text || "").trim();
  const boardish = /(大屏|看板|驾驶舱|仪表盘|数据可视化|可视化|报表)/i.test(raw);
  const webish = /(网页|h5|前端|html|落地页|网站|站点|页面|首页|官网|门户|后台|管理系统)/i.test(raw);
  const deliverable = boardish || webish ? "web" : contract.deliverable;
  const reason =
    carrier === "html"
      ? `交付形态「${deliverable}」→ 载体 html（web_exe 套壳）`
      : `用户点名原生语言 → 载体 ${carrier}`;
  return { deliverable, language: contract.language, carrier, dataSource, reason };
}

/**
 * 载体一致性校验：磁盘产物与契约载体不符时，返回违规，而不是"顺着磁盘走"。
 * 这就是把 commands/build.rs 那处"自动改走 cpp17"的洗白逻辑关进笼子的纯函数版本。
 */
export function carrierMismatch(carrier: Carrier, filePaths: string[]): CarrierViolation | null {
  const hasHtml = filePaths.some((p) => /\.(html?|vue|js|ts|css|json|md)$/i.test(p));
  const hasSrc = filePaths.some((p) => /\.(c|cc|cpp|cxx|h|hpp)$/i.test(p));
  const hasPy = filePaths.some((p) => /\.py$/i.test(p));

  if (carrier === "html" && !hasHtml && (hasSrc || hasPy)) {
    return {
      code: "CARRIER_MISMATCH",
      desc: "契约要求 html 载体，但产物只写了原生源码",
      detail: `期望 .html，实际 ${filePaths.filter((p) => /\.(c|cc|cpp|cxx|h|hpp|py)$/i.test(p)).join(", ")}`,
    };
  }
  if (carrier === "cpp" && !hasSrc && !hasHtml) {
    return { code: "CARRIER_MISMATCH", desc: "契约要求原生 C++ 载体，但未发现任何源码", detail: filePaths.join(", ") };
  }
  return null;
}

/**
 * "假成功"检测：agent 声称"分析已完成 / 未生成代码 / 纯文本结果"，
 * 但落盘产物非空 —— 二者矛盾即违规。防"跑通了却报没跑"与"没跑却报跑了"两种假象。
 */
export function falseSummaryDetect(summary: string, filePaths: string[]): CarrierViolation | null {
  const claimsNoArtifact = /(未生成(新)?代码|纯文本结果|仅分析|分析已完成[^\n]*未(生成|产出|落盘)|不产生文件)/i.test(summary ?? "");
  const hasArtifact = (filePaths ?? []).length > 0;
  if (claimsNoArtifact && hasArtifact) {
    return {
      code: "FALSE_SUMMARY",
      desc: "小结声称未生成产物，但实际存在落盘产物，归因与产物矛盾",
      detail: filePaths.join(", "),
    };
  }
  return null;
}

/**
 * 大屏五要素：标题 / 时间标注 / 主图 / 图例 / 数据来源。缺一项即判"不完整"。
 * 这是把 project.rs 现有 4 项视觉门禁（图标/背景/圆角/字体）补到"内容完整"的纯函数版。
 */
export function dashboardGaps(html: string): string[] {
  const gaps: string[] = [];
  if (!/<title[^>]*>[^<]+<\/title>/i.test(html) && !/(<h[1-6][^>]*>|chart\.setOption|title\s*:)/i.test(html)) {
    gaps.push("缺标题");
  }
  if (!/(\d{4}[-/年]\d{1,2}|更新时间|time|date)/i.test(html)) gaps.push("缺时间标注");
  if (!/(canvas|svg|echarts|chart|d3|高德|leaflet|img)/i.test(html)) gaps.push("缺可视化主图");
  if (!/(legend|图例|series\s*:|data\s*:)/i.test(html)) gaps.push("缺图例/数据序列");
  if (!/(数据来源|来源|source|api|fetch|\.csv|\.json|接口)/i.test(html)) gaps.push("缺数据来源说明");
  return gaps;
}

/** 前端实际可选的构建流水线（与 Rust start_build 支持的四种一致） */
export type PipelineType = "cpp17" | "python" | "web_exe" | "html_apk";

/** src/ 磁盘上真实存在的源码类别 */
export interface DiskSources {
  py: boolean;
  cpp: boolean;
  html: boolean;
}

export interface PipelineDecision {
  type: PipelineType;
  carrier: Carrier;
  /** 仅当发生改判时给一句人话原因（进 BUILD 日志）；未改判为空串 */
  reason: string;
}

/**
 * 把 DRC 载体契约落成一条具体流水线。
 *
 * 2026-11-26 打地鼠真机：需求是网页游戏，技能语言也是 html，但项目目录里残留上一轮的
 * `src/main.cpp`（内容是「缺项目依赖清单」的占位报错），旧逻辑按「磁盘有 cpp 就改 cpp17」
 * 把网页需求洗成原生流水线，最后把那段占位报错编译成 exe —— 用户双击看到
 * "Missing project dependency manifest. Please provide it."。
 *
 * 规则：**需求载体 > 磁盘残留**。磁盘只在语义不冲突时做一致性校正：
 *   - 只有 py / 只有 html / 只有 cpp 时才允许纠正；
 *   - html + cpp 混合 → 尊重需求载体，绝不让残留 cpp 覆盖 html；
 *   - 需求载体是 html 而磁盘只有 cpp → 不改判，交给后端 fail-closed 报「缺 index.html」。
 */
export function decidePipeline(input: {
  reqText: string;
  language: string;
  /** 技能状态给出的初始流水线 */
  current: PipelineType;
  disk: DiskSources;
}): PipelineDecision {
  const spec = buildDeliverySpec(input.reqText, { language: input.language });
  const carrier = spec.carrier;
  const initial = input.current;
  let type: PipelineType = initial;

  // 用户在原文里点名语言 → 该语言是硬约束，磁盘残留也不许把它改走别的流水线
  const explicitNative = /(c\+\+|cpp|c语言|qt|win32|原生|控制台|桌面程序|桌面应用|mfc|delphi)/i.test(
    input.reqText,
  );
  const explicitPython = /python/i.test(input.reqText);

  // ① 需求载体锁定
  if (carrier === "html") type = "web_exe";
  else if (carrier === "cpp") type = "cpp17";
  else if (carrier === "python") type = "python";

  // ② 磁盘一致性校正（唯一类别才纠正；点名语言时绝不反向改判）
  const { py, cpp, html } = input.disk;
  if (py && !cpp && !html && !explicitNative) type = "python";
  else if (html && !cpp && !py && !explicitNative && !explicitPython) type = "web_exe";
  else if (cpp && !html && !py && carrier !== "html") type = "cpp17";

  let reason = "";
  if (type !== initial) {
    reason =
      type === "cpp17"
        ? "DRC：需求/磁盘指向原生 C++ → 锁定 cpp17（禁止 web_exe 套壳）"
        : type === "web_exe"
          ? "DRC：需求是网页载体 → 锁定 web_exe（忽略目录里遗留的 cpp/py 源码）"
          : type === "python"
            ? "DRC：需求/磁盘指向 Python → 锁定 python 流水线"
            : `DRC：按需求载体改为「${type}」流水线`;
  } else if (html && cpp && carrier === "html") {
    reason = "DRC：目录里同时残留 html 与 cpp，按需求载体保持 web_exe（残留 cpp 不参与打包）";
  }
  return { type, carrier, reason };
}
