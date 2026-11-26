// 接单台（意图探员）：把用户的一句话梳理成「几件事 + 目标目录 + 先后依赖」。
//
// 设计口径（刘总 2026-11-25）：主脑总控全局，不要求它自己把话理解透；
// 探员负责洞察意图、梳理任务；之后由办公室经理分发、按岗执行。
//
// 本文件只做**确定性的梳理**（纯函数、可单测、零 token）：
//   1. 剥掉输入框附加的「本次操作目标」区块，单独取出目标目录；
//   2. 按顺序连接词（然后 / 接着 / 之后…）与并列连接词（同时 / 另外 / 分号…）切成几件事；
//   3. 同一件事里「先分析、后出东西」再拆开（分析 → 报告 / 分析 → 大屏）；
//   4. 每件事判类型（分析 / 报告 / 制作 / 修改），并标出它依赖哪件先完成。
// runIntake 在此基础上问一次副脑，只在本地判成「纯对话」时用来兜底纠偏。
import { api, type IntentResult } from "../api/invoke";
import { extractDevAnalysisTarget } from "./devmodePure";
import { isPureChatTurn } from "./requirement";

export type GoalKind = "analyze" | "report" | "build" | "modify";

export interface IntakeGoal {
  /** 工单代号：A / B / C… */
  id: string;
  kind: GoalKind;
  /** 工单标题（面板与终端显示） */
  title: string;
  /** 这件事的原话片段 */
  text: string;
  /** 产出描述 */
  deliverable: string;
  /** 必须先完成的工单代号 */
  dependsOn: string[];
}

export interface IntakeResult {
  /** chat = 只对话不开工；single = 一件事；multi = 多件事 */
  mode: "chat" | "single" | "multi";
  /** 「我理解你要…」回显 */
  echo: string;
  goals: IntakeGoal[];
  targetDir: string | null;
  targetKind: "dir" | "file" | null;
}

/** 顺序连接词：后一件事建立在前一件的基础上 */
const SEQ_WORDS = ["然后", "接着", "随后", "之后", "其次", "最后", "再"];
/** 并列连接词：几件事互不相干 */
const PAR_WORDS = ["同时", "另外", "还有", "以及", "；", ";", "。", "\n"];
/** 连接词后面必须紧跟一个动作，才算真的在引出下一件事（「同时支持多人」不算） */
const ACTION_START =
  /^(你|请|帮我|帮忙|给|把|将|写|生成|做|制作|输出|开发|搭建|创建|实现|分析|梳理|总结|出|弄|搞|设计|画|改|优化|修复|加|删|测试|检查|统计|导出|保存|运行|编译|打包|发|建|基于|根据|用它|用这个|参考|来)/;

/** 同一件事里「先分析、后出东西」：在出东西的动词前拆开 */
const INTRA_RE =
  /(分析|梳理|研究|检查|评估|了解|看看|审查|诊断|解读|统计)[^，。；,、]{0,14}?(?:之后|以后|后|并|且|再)?(生成|写出|输出|制作|做出|写个|写一个|写一份|搭建|做一个|做个|开发|创建|实现|出一份|出个)/g;

const REPORT_RE =
  /(总结报告|报告|文档|说明书|白皮书|方案书|汇报|纪要|readme|\.md\b|\.docx?|word|ppt|幻灯|总结)/i;
const MAKE_RE = /(生成|写|做|出|输出|制作|整理|汇总|产出|形成|给我|帮我)/;
const MODIFY_RE =
  /(修改|优化|重构|修复|改成|调整|加上|增加|删掉|去掉|升级|替换|重写|改进)/;
const ANALYZE_RE =
  /(分析|梳理|研究|评估|检查|审查|诊断|解读|统计|了解|看看|看一下|摸清|盘点|走查|摸底)/;
const BUILD_RE =
  /(写|生成|制作|开发|搭建|创建|实现|设计|做一个|做个|做一|做出|做大屏|建|大屏|看板|页面|网页|网站|html|程序|软件|小游戏|游戏|app|exe|工具|脚本|面板|图表|可视化|dashboard|插件|应用|系统|客户端|接口|功能|模块)/i;
/** 制作类里可以作为产物名的具体名词 */
const PRODUCT_RE =
  /(数据大屏|大屏|看板|仪表盘|可视化|dashboard|页面|网页|网站|html|小游戏|游戏|程序|软件|app|exe|工具|脚本|插件|应用|系统|客户端)/i;
/** 网页类产物：在目标目录 output 下做成单文件网页，不走会清理源码的开发流水线 */
const WEB_PRODUCT_RE = /(大屏|看板|仪表盘|可视化|dashboard|html|网页|页面|网站|h5)/i;

/** 元问题 / 能力问询：只是在问，不是在派活 */
const META_Q_RE =
  /(会不会|还会不会|能否|能不能|可不可以|是不是|行不行|对不对|用错|出错|靠谱吗|可以吗|行吗|怎么看待|什么是|为什么)/;
const IMPERATIVE_RE = /(帮我|给我|替我|我要|我想要|请|麻烦)/;
const CHAIN_RE = /(然后|接着|之后|并)/;

type Piece = { text: string; connector: "seq" | "par" | "none" };

function connectorOf(word: string): "seq" | "par" {
  return SEQ_WORDS.includes(word) ? "seq" : "par";
}

/**
 * 按连接词切成几段。
 * 连接词后面必须紧跟一个动作才算在引出下一件事——
 * 「同时支持多人在线」里的「同时」不是连接词，不能把一句话劈开。
 */
export function splitPieces(body: string): Piece[] {
  const words = [...new Set([...SEQ_WORDS, ...PAR_WORDS])];
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const out: Piece[] = [];
  let last = 0;
  let pendingConnector: "seq" | "par" = "seq";
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const before = body.slice(last, m.index).trim();
    const after = body.slice(m.index + m[0].length).trimStart();
    if (before.length < 2 || !ACTION_START.test(after)) continue;
    out.push({ text: before, connector: out.length === 0 ? "none" : pendingConnector });
    pendingConnector = connectorOf(m[0]);
    last = m.index + m[0].length;
  }
  const tail = body.slice(last).trim();
  if (tail) out.push({ text: tail, connector: out.length === 0 ? "none" : pendingConnector });
  return out;
}

/** 去掉输入框附加的「本次操作目标」及其后内容（目标目录单独取） */
export function stripTargetBlock(raw: string): string {
  const cut = raw.indexOf("【本次操作目标】");
  return (cut >= 0 ? raw.slice(0, cut) : raw).trim();
}

/** 只对话不开工：纯聊天，或句尾带问号的元问题 */
export function isChatOnly(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (isPureChatTurn(t)) return true;
  const endsWithQ = /[？?]\s*$/.test(t);
  return endsWithQ && META_Q_RE.test(t) && !IMPERATIVE_RE.test(t) && !CHAIN_RE.test(t);
}

/** 同一段里「先分析、后出东西」再拆开；拆出的后半段依赖前半段 */
function splitIntra(piece: Piece): Piece[] {
  const out: Piece[] = [];
  let rest = piece.text;
  let connector = piece.connector;
  for (let guard = 0; guard < 4; guard++) {
    INTRA_RE.lastIndex = 0;
    const m = INTRA_RE.exec(rest);
    if (!m || !m[2]) break;
    const at = m.index + m[0].indexOf(m[2]);
    const head = rest.slice(0, at).trim();
    const tail = rest.slice(at).trim();
    if (head.length < 2 || tail.length < 2) break;
    out.push({ text: head, connector });
    connector = "seq"; // 「分析后出东西」：后半段依赖前半段
    rest = tail;
  }
  out.push({ text: rest, connector });
  return out;
}

/** 这件事属于哪一类（hasTarget：这句话是否挂了目标目录；目前分类本身不依赖它，保留给调用方判断归属） */
export function classifyPiece(text: string, _hasTarget: boolean): GoalKind {
  const t = text.trim();
  // 「生成总结报告」里的「生成」也是制作动词，所以报告先判
  if (REPORT_RE.test(t) && MAKE_RE.test(t)) return "report";
  // 只说要分析、检查、研究，没有任何改动意思 → 只读调查
  if (ANALYZE_RE.test(t) && !MODIFY_RE.test(t)) return "analyze";
  // 有改动意思就是修改（「把按钮改成蓝色」）；没挂目录的单件修改不归派单链路管，由调用方交回原路径
  if (MODIFY_RE.test(t)) return "modify";
  if (BUILD_RE.test(t)) return "build";
  // 认不出具体动作：按只读调查处理，绝不直接开工写码
  return "analyze";
}

function titleFor(kind: GoalKind, text: string, index: number): string {
  switch (kind) {
    case "analyze":
      return "项目分析（只读）";
    case "report":
      return "总结报告";
    case "modify":
      return "修改现有项目";
    case "build": {
      const m = PRODUCT_RE.exec(text);
      return `制作：${m ? m[1] : "新产物"}`;
    }
    default:
      return `任务 ${index + 1}`;
  }
}

function deliverableFor(kind: GoalKind, text: string, index: number): string {
  const n = String(index + 1).padStart(2, "0");
  if (kind === "analyze") return `output/${n}-项目分析.md`;
  if (kind === "report") return `output/${n}-总结报告.md`;
  if (kind === "modify") return "对目标项目的修改";
  if (isWebBuild(text)) {
    const m = PRODUCT_RE.exec(text);
    return `output/${n}-${m ? m[1] : "新产物"}/index.html`;
  }
  return "开发流水线产物（编译通过的可运行文件）";
}

/** 网页类制作：单文件网页，落在目标目录 output 下 */
export function isWebBuild(text: string): boolean {
  return WEB_PRODUCT_RE.test(text);
}

const ID = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const CN = "①②③④⑤⑥⑦⑧⑨⑩";

/** 引用前一件产物的说法：有这些词，后一件事就依赖前一件的分析或报告 */
const REF_RE = /(根据|基于|按照|参照|结合|参考|用它|用这个|用这份|上述|这份|该报告|基于报告)/;

/** 确定性地把一句话梳理成几件事（纯函数） */
export function buildIntake(raw: string): IntakeResult {
  const target = extractDevAnalysisTarget(raw);
  const targetDir = target ? target.path : null;
  const targetKind = target ? target.kind : null;
  const body = stripTargetBlock(raw);
  if (isChatOnly(body)) {
    return { mode: "chat", echo: "", goals: [], targetDir, targetKind };
  }

  const pieces = splitPieces(body).flatMap(splitIntra);
  const goals: IntakeGoal[] = [];
  // 记录每段的连接词，用于判断依赖
  let lastEvidenceId: string | null = null; // 最近一件「分析 / 报告」
  let lastId: string | null = null;
  pieces.forEach((p, i) => {
    if (p.text.length < 2) return;
    const kind = classifyPiece(p.text, !!target);
    const id = ID[goals.length] ?? `T${goals.length + 1}`;
    const dependsOn: string[] = [];
    const evidence = lastEvidenceId ?? lastId;
    if (i > 0 && evidence && (p.connector === "seq" || REF_RE.test(p.text))) {
      dependsOn.push(evidence);
    }
    goals.push({
      id,
      kind,
      title: titleFor(kind, p.text, goals.length),
      text: p.text,
      deliverable: deliverableFor(kind, p.text, goals.length),
      dependsOn,
    });
    lastId = id;
    if (kind === "analyze" || kind === "report") lastEvidenceId = id;
  });

  if (goals.length === 0) {
    return { mode: "chat", echo: "", goals: [], targetDir, targetKind };
  }
  const echo =
    `我理解你要：${goals.map((g, i) => `${CN[i] ?? `${i + 1}.`}${g.title}`).join("；")}` +
    (targetDir ? `（目标目录：${targetDir}）` : "");
  return { mode: goals.length > 1 ? "multi" : "single", echo, goals, targetDir, targetKind };
}

/** 副脑超时：慢或挂时保持本地结论，绝不卡主流程 */
const BRAIN_TIMEOUT_MS = 3000;

/**
 * 接单：本地梳理 + 副脑兜底。
 * 本地判成「纯对话」时问一次副脑；副脑明确说是执行类动作，才改判为一件待办。
 */
export async function runIntake(raw: string): Promise<IntakeResult> {
  const local = buildIntake(raw);
  if (local.mode !== "chat") return local;
  let hint: IntentResult | null = null;
  try {
    hint = await Promise.race([
      api.routeIntent(raw),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), BRAIN_TIMEOUT_MS)),
    ]);
  } catch {
    hint = null;
  }
  const action = String(hint?.action ?? "").trim();
  if (!hint || !/^(create|modify|build|analyze)$/.test(action)) return local;
  const body = stripTargetBlock(raw);
  if (!body) return local;
  const kind = classifyPiece(body, !!local.targetDir);
  const goal: IntakeGoal = {
    id: "A",
    kind,
    title: titleFor(kind, body, 0),
    text: body,
    deliverable: deliverableFor(kind, body, 0),
    dependsOn: [],
  };
  return {
    mode: "single",
    echo: `我理解你要：${CN[0]}${goal.title}${local.targetDir ? `（目标目录：${local.targetDir}）` : ""}`,
    goals: [goal],
    targetDir: local.targetDir,
    targetKind: local.targetKind,
  };
}
