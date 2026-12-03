// G21 验收清单：把「编译通过」升级为「按需求逐条核对」。
//
// 目标：每次任务都有 3~6 条用户能看懂、程序能机械核对的验收项，
// 构建成功时逐条给出 passed / failed / skipped，失败项写进日志，不再是「AI 说做完了」。
//
// 设计约束：
//   - 纯规则、零 token、零副作用，便于单测覆盖；
//   - 只做确定性可判定的项（产物/计分/键盘/重开/中文/单文件/占位实现），
//     语义级判断仍交给 intentContract / independentVerifier。
import type { CodeLanguage } from "./skills";
import { dashboardGaps } from "../utils/deliverySpec";

export type AcceptanceCheck =
  | "build"
  | "runs"
  | "score"
  | "keyboard"
  | "restart"
  | "chinese"
  | "single-file"
  | "no-placeholder"
  | "dashboard-data";

export interface AcceptanceItem {
  id: string;
  /** 用户可读的验收项（写进日志/摘要） */
  label: string;
  /** must = 未通过即验收不通过；should = 只提示 */
  kind: "must" | "should";
  check: AcceptanceCheck;
}

export type AcceptanceStatus = "passed" | "failed" | "skipped";

export interface AcceptanceItemResult {
  item: AcceptanceItem;
  status: AcceptanceStatus;
  /** 证据：命中的代码片段或跳过原因 */
  evidence: string;
}

export interface AcceptanceReport {
  results: AcceptanceItemResult[];
  passed: number;
  failed: number;
  skipped: number;
  /** 所有 must 项均未失败 */
  ok: boolean;
  /** 一句话摘要（写日志用） */
  summary: string;
}

export interface AcceptanceCtx {
  /** 本轮最终源码（空则跳过代码类检查） */
  code: string;
  language?: CodeLanguage;
  /** 编译是否通过（false 时直接判失败） */
  buildOk?: boolean;
  /** 系统探针是否通过；undefined = 未运行探针（如 APK）→ skipped */
  probeOk?: boolean;
}

const MAX_ITEMS = 6;

interface Rule {
  check: AcceptanceCheck;
  label: string;
  kind: "must" | "should";
  /** 需求命中才产出该验收项 */
  req: RegExp;
}

/** 需求 → 验收项的规则表（顺序即优先级；always 项由调用方先放）。 */
const RULES: Rule[] = [
  { check: "score", label: "有计分/得分展示并随操作变化", kind: "must", req: /计分|分数|得分|score|积分/i },
  { check: "keyboard", label: "键盘输入已接入（方向键 / 按键事件）", kind: "must", req: /键盘|方向键|WASD|空格键|按键|keydown/i },
  { check: "restart", label: "有「重新开始 / 再来一局」入口", kind: "should", req: /重新开始|重开|再玩一次|再来一局|restart|reset/i },
  { check: "chinese", label: "界面文案为中文，无英文报错", kind: "should", req: /[\u4e00-\u9fa5]/ },
  { check: "dashboard-data", label: "大屏有真实数据来源与可视化主图（非硬编码假数据）", kind: "must", req: /大屏|看板|dashboard|驾驶舱|数据可视化|可视化看板|报表/i },
];

/**
 * 按需求生成 3~6 条验收项。
 *
 * 前两项恒定：编译产出、产物可启动；其余按需求关键词追加，must 优先。
 */
export function buildAcceptance(
  requirement: string,
  opts: {
    language?: CodeLanguage;
    /** 【意图唯一事实源】从 UnifiedIntentIR.features 注入，优先于原话正则 */
    irFeatures?: string[];
    /** 【意图唯一事实源】从 UnifiedIntentIR.excluded 注入，转成「禁止生成」验收项 */
    irExcluded?: string[];
  } = {},
): AcceptanceItem[] {
  const req = String(requirement ?? "");
  const items: AcceptanceItem[] = [
    { id: "build", label: "编译通过并产出可执行文件", kind: "must", check: "build" },
    { id: "runs", label: "产物能启动运行（无崩溃 / 秒退）", kind: "must", check: "runs" },
  ];
  // 【智能对齐 · 修复4】验收项优先从意图 IR 取值（理解→执行→验收同源），
  // 原话正则只作 IR 缺失时的兜底，杜绝「副脑抽出 features 但验收还在重扫关键词」。
  const featureText = (opts.irFeatures ?? []).join("、");
  for (const r of RULES) {
    if (r.check === "chinese" && opts.language === "html") {
      // H5 同样要求中文，只是标签换成页面文案
      items.push({ id: r.check, label: "页面文案为中文，无英文报错", kind: r.kind, check: r.check });
      continue;
    }
    const hitByIR = featureText && r.req.test(featureText);
    if (hitByIR || r.req.test(req)) {
      items.push({ id: r.check, label: r.label, kind: r.kind, check: r.check });
    }
  }
  // 明确排除项（「不是网页」）转成验收条目，让「禁止生成什么」也可被核对。
  for (const ex of (opts.irExcluded ?? []).slice(0, 2)) {
    const clean = String(ex).trim().slice(0, 24);
    if (clean) {
      items.push({
        id: `excluded-${clean}`,
        label: `未生成用户排除的内容：${clean}`,
        kind: "must",
        check: "no-placeholder",
      });
    }
  }
  if (opts.language === "html") {
    items.push({
      id: "single-file",
      label: "单文件可离线运行（无本地外链资源）",
      kind: "must",
      check: "single-file",
    });
  }
  items.push({
    id: "no-placeholder",
    label: "无 TODO / 占位实现（功能是写出来的，不是留空的）",
    kind: "must",
    check: "no-placeholder",
  });
  // must 优先、保持原始顺序；最多 6 条，避免刷屏
  const musts = items.filter((i) => i.kind === "must");
  const shoulds = items.filter((i) => i.kind !== "must");
  return [...musts, ...shoulds].slice(0, MAX_ITEMS);
}

interface Judge {
  ok: boolean;
  evidence: string;
}

function find(re: RegExp, code: string): string | null {
  const m = re.exec(code);
  return m ? m[0].slice(0, 60) : null;
}

function judgeCode(check: AcceptanceCheck, code: string): Judge {
  switch (check) {
    case "score": {
      // 初始化、内部更新、静态文案单独出现都不算完成：分数必须变化并输出给用户。
      const update = find(
        /score\s*(?:\+\+|--|\+=|-=|\*=|\/=)|score\s*=\s*score\s*[+\-*/]|score\s*=\s*[^;\n]{0,40}\bscore\b/i,
        code,
      );
      const display = find(
        /(?:textContent|innerText|innerHTML)\s*=\s*[^;\n]*(?:\bscore\b|分数|计分|得分)|std::cout\s*<<[^;\n]*\bscore\b|\bprintf\s*\([^;\n]*\bscore\b|\bprint\s*\([^;\n]*\bscore\b|\{\{[^}\n]*\bscore\b[^}\n]*\}\}/i,
        code,
      );
      const label = find(/分数|计分|得分|Score/i, code);
      if (update && display) {
        return { ok: true, evidence: `命中计分更新「${update}」与可见展示「${display}」` };
      }
      return {
        ok: false,
        evidence: update
          ? `只有计分更新「${update}」、未见用户可见展示`
          : label
            ? `只有计分文案「${label}」、未见分数随操作变化并展示`
            : "源码中未找到计分相关实现",
      };
    }
    case "keyboard": {
      const hit = find(/GetAsyncKeyState|WM_KEYDOWN|GetKeyState|addEventListener\(\s*["']key/, code);
      return { ok: !!hit, evidence: hit ? `命中「${hit}」` : "源码中未找到键盘输入处理" };
    }
    case "restart": {
      const hit = find(/重新开始|重新玩|再来一局|重开|restart|reset/i, code);
      return { ok: !!hit, evidence: hit ? `命中「${hit}」` : "未找到重新开始入口" };
    }
    case "chinese": {
      const hit = find(/[\u4e00-\u9fa5]{2,}/, code);
      return { ok: !!hit, evidence: hit ? `命中中文文案「${hit}」` : "源码中没有中文文案" };
    }
    case "single-file": {
      const localRef = find(/(?:src|href)\s*=\s*["'](?:\.{1,2}\/|\/)[^"']+["']/i, code);
      return {
        ok: !localRef,
        evidence: localRef ? `存在本地外链资源：${localRef}` : "无本地外链资源",
      };
    }
    case "no-placeholder": {
      const hit = find(/\bTODO\b|\bFIXME\b|待实现|占位实现|not implemented/i, code);
      return { ok: !hit, evidence: hit ? `发现占位标记：${hit}` : "无占位标记" };
    }
    case "dashboard-data": {
      const gaps = dashboardGaps(code);
      return {
        ok: gaps.length === 0,
        evidence: gaps.length ? `大屏缺：${gaps.join("、")}` : "大屏标题/时间/主图/图例/数据来源齐全",
      };
    }
    default:
      return { ok: true, evidence: "无需代码检查" };
  }
}

/** 按上下文逐条核对验收项（纯函数）。 */
export function checkAcceptance(
  items: AcceptanceItem[],
  ctx: AcceptanceCtx,
): AcceptanceReport {
  const code = String(ctx.code ?? "");
  const results: AcceptanceItemResult[] = items.map((item) => {
    if (item.check === "build") {
      if (ctx.buildOk === false) {
        return { item, status: "failed", evidence: "编译未通过" };
      }
      return { item, status: "passed", evidence: "编译通过且有产物" };
    }
    if (item.check === "runs") {
      if (ctx.probeOk === false) {
        return { item, status: "failed", evidence: "运行探针未通过" };
      }
      if (ctx.probeOk === undefined) {
        return { item, status: "skipped", evidence: "该产物不适用运行探针（如安卓 APK）" };
      }
      return { item, status: "passed", evidence: "运行探针通过" };
    }
    if (!code.trim()) {
      return { item, status: "skipped", evidence: "没有可检查的源码" };
    }
    const j = judgeCode(item.check, code);
    return { item, status: j.ok ? "passed" : "failed", evidence: j.evidence };
  });

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const hardFailed = results.filter((r) => r.status === "failed" && r.item.kind === "must");
  const ok = hardFailed.length === 0;
  const failLabel = results
    .filter((r) => r.status === "failed")
    .map((r) => r.item.label)
    .join("、");
  const summary = ok
    ? `验收清单 ${passed}/${results.length} 项通过${skipped ? `（跳过 ${skipped}）` : ""}`
    : `验收清单 ${passed}/${results.length} 项通过，未通过：${failLabel}`;
  return { results, passed, failed, skipped, ok, summary };
}
