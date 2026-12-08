// 提示词 / 协议组装与可自愈判定（由 stores/agent.ts 拆出的辅助层）。
// 不持有 store 状态：只做文本拼装、RAG 选文件与失败分类；store 只负责调度。
import { emit } from "@tauri-apps/api/event";
import { api } from "../api/invoke";
import { creedBlock } from "../utils/architectCreed";
import { disciplineBlockFor } from "../utils/conversationDiscipline";
import { roleSystemBlock } from "../utils/managerAgent";
import {
  loadSkillMount,
  loadUiMount,
  loadMaterialMount,
  loadLogoMount,
  loadModernWebMount,
  loadTaggedSkillBlock,
  loadRoutedSkillBlock,
} from "../utils/skillMount";
import { extractHardRules, fitProtocolBudget, WEB_SINGLE_MSG_BUDGET } from "../utils/webProtocolBudget";
import { useAgentStore } from "../stores/agent";
import { envRules, isPlainWebMode, kidStyleRule, liteProtocol, requirementContractBlock, systemProtocol } from "../stores/agentPrompts";
import { isVagueRequirement, useDevmodeStore } from "../stores/devmode";
import { useLogStore } from "../stores/log";
import { useProjectStore } from "../stores/project";
import { useRequirementStore } from "../stores/requirement";
import { useSkillsStore } from "../stores/skills";

export function selfEvoSystemBlock(): string {
  if (!useDevmodeStore().allowBrainSelfEdit) return "";
  return [
    "",
    "【源码自举 · 最高优先级警告】",
    "✅ 你的工作区是 WebToExeLhm 源码（开发者模式已开启【允许主脑修改自身源码】）。",
    "✅ 你可以修改自己：用 read_self_source 读自身源码、apply_self_patch 提交 SEARCH/REPLACE 精确补丁。",
    "✅ 自举沙箱已生效：apply_self_patch 每次自改前自动快照原始内容，改坏可用 rollback_self_patch 一键还原。",
    "⚠️ 只允许精确补丁，禁止整文件覆盖自身源码；Rust 改动（.rs）需重启 tauri 生效，前端改动热重载。",
    "⚠️ 高危能力：修改自身源码前必须先 read_self_source 确认现状；补丁失败绝不重试硬改，改坏先 rollback_self_patch 还原。",
  ].join("\n");
}

/**
 * L7 支付页识别：命中即在首份代码落盘前召集
 * Architect → Coder → QA → Healer 圆桌，做资金链路评审。
 */
export const PAYMENT_REQUIREMENT_RE =
  /支付|付款|收银|结算|充值|钱包|退款|checkout|payment|stripe|paypal|alipay|wechat\s*pay/i;

/** 全量注入阈值：项目源码总量在此之下时不做选择，直接全量发给主脑 */
export const RAG_FULL_BYTES = 48 * 1024;
/** 定向注入预算：选中文件合计不超过该值，避免 Prompt 无限膨胀 */
export const RAG_BUDGET_BYTES = 96 * 1024;

/**
 * 【自主提示词优化】宽泛需求的「专业设计规范」块（同一需求只解析一次）。
 * 专业模式走网页注入，这里是唯一能改写 Prompt 的位置：在【用户需求】前静默插入规范，
 * 让「给我写个打地鼠游戏」也带上完整玩法 / 打击感 / 数值 / 工程约束。
 */
const promptEnhanceCache = new Map<string, string>();

export async function promptEnhanceBlock(requirement: string): Promise<string> {
  const key = requirement.trim();
  if (!key || !isVagueRequirement(key)) return "";
  const cached = promptEnhanceCache.get(key);
  if (cached !== undefined) return cached;
  let spec: Awaited<ReturnType<ReturnType<typeof useDevmodeStore>["fetchPromptSpec"]>> = null;
  try {
    spec = await useDevmodeStore().fetchPromptSpec(key);
  } catch {
    spec = null;
  }
  if (!spec) {
    promptEnhanceCache.set(key, "");
    return "";
  }
  const from = spec.source === "local" ? "内置高分模板" : `prompts.chat《${spec.title}》`;
  const block = `【专业设计规范】（主脑自动匹配：${from}，必须遵守）\n${spec.content}`;
  if (promptEnhanceCache.size > 20) promptEnhanceCache.clear();
  promptEnhanceCache.set(key, block);
  useLogStore().push(
    "BRAIN",
    `[主脑] 检测到需求较宽泛，已自动匹配「${spec.title}」高分模板进行代码增强...`,
    "info",
  );
  return block;
}

/**
 * 组装最终发送的协议：技能约束 + 系统身份卡 + Project RAG 现有代码 + 用户需求。
 * RAG 失败（目录不可读等）不阻断发送，只记日志降级为纯需求。
 */
export async function buildProtocol(requirement: string, siteId?: string, lite = false): Promise<string> {
  const project = useProjectStore();
  const contextBlock = project.root ? await ragContextBlock(project.root, requirement) : "";
  // 首轮走瘦身协议：模板从 3000+ 字压到几百字，避免被转成附件通道（V8.4.7）
  const rawBase = lite
    ? liteProtocol(requirement, siteId ?? "", contextBlock)
    : systemProtocol(requirement, siteId, contextBlock);
  // 【架构师心智铁律】强制注入最前端：先勘察→找根因→出 Plan→才动手；失败必须诚实回报。
  // 专业 / 儿童模式不注入：这两种模式约定「只给编译约束 + 需求本体」，不前置平台提示词。
  let base = isPlainWebMode() ? rawBase : `${creedBlock(lite)}\n\n${rawBase}`;
  // 🧭 对话纪律：用户显式控制语（先听 / 只问一个 / 别套模板 / 撤回假设 / 不要总结）
  // 必须让下游模型也看到；无控制语时纪律块为空，协议与旧版完全一致。
  const disciplineBlock = disciplineBlockFor(requirement);
  if (disciplineBlock && base.includes("\n【用户需求】")) {
    base = base.replace("\n【用户需求】", `\n${disciplineBlock}\n\n【用户需求】`);
  }
  // P0-1：把结构化任务规格（TaskSpec）插到【用户需求】之前，作为可验收的合同。
  // 无任务规格（未走 requirement.analyze）时保持原协议不变。
  // 专业 / 儿童模式不注入：需求理解属于开发者模式的能力，网页 AI 自己会理解。
  let specBlock = useRequirementStore().taskSpecBlock;
  if (isPlainWebMode()) specBlock = "";
  const withSpec =
    specBlock && base.includes("\n【用户需求】")
      ? base.replace("\n【用户需求】", `\n${specBlock}\n\n【用户需求】`)
      : base;
  // 断点续传：若本轮有「流式中断抢救的已生成部分代码」，作为锚点追加，让 AI 从断点续写，
  // 而不是从头重新生成（保住已生成内容 + 省 token）。成功抓码 / 新需求时锚点自动清空。
  const anchor = useAgentStore().partialResumeBlock();
  // 自主提示词优化：宽泛需求静默补一段专业设计规范（远程模板库 → 内置高分模板兜底）。
  // 专业 / 儿童模式关闭：这一层是平台替网页 AI「补脑」，用户明确要求不要前置提示词。
  const enhance = isPlainWebMode() ? "" : await promptEnhanceBlock(requirement);
  const withEnhance =
    enhance && withSpec.includes("\n【用户需求】")
      ? withSpec.replace("\n【用户需求】", `\n${enhance}\n\n【用户需求】`)
      : withSpec;
  // Self-Improving 级别三 · 源码自举：开关开启时在【用户需求】前注入特殊 System Prompt
  const selfEvoBlock = selfEvoSystemBlock();
  const withSelf = selfEvoBlock
    ? withEnhance.replace("\n【用户需求】", `\n${selfEvoBlock}\n\n【用户需求】`)
    : withEnhance;
  // L6 多智能体自主编排：网页通道角色判定（os/research/ui/code/chat），非 chat 角色注入
  // 「【角色化编排 · role】+ 工作规范 + 失败换角色计划链」。chat 角色 / 空需求返回空串，不注入。
  const roleBlock = roleSystemBlock(requirement);
  const withRole = roleBlock
    ? withSelf.replace("\n【用户需求】", `\n${roleBlock}\n\n【用户需求】`)
    : withSelf;
  // 多文件技能包挂载（dev-expert-pro）：@Architect/@Coder/@QA 或 @专题 才触发，
  // 读盘失败只记日志、绝不阻断发送；无标签时 block 为空，行为与旧版完全一致。
  const mount = await loadSkillMount(requirement);
  const withMount = mount.block
    ? withRole.replace("\n【用户需求】", `\n${mount.block}\n\n【用户需求】`)
    : withRole;
  if (mount.log.length) {
    const ilog = useLogStore();
    for (const line of mount.log) ilog.push("SKILL", line);
  }
  // UI 审阅技能包（uizze-ui）：H5 / 大屏 / 网页 / 桌面界面类任务**默认自动挂载**，
  // 用户不必记得打 @uizze 标签；非 UI 任务或被判定为闲聊时不注入，行为与接入前一致。
  const uiMount = await loadUiMount(requirement, { language: useSkillsStore().language });
  const withUi = uiMount.block
    ? withMount.replace("\n【用户需求】", `\n${uiMount.block}\n\n【用户需求】`)
    : withMount;
  // 界面材质设计（html_material_design）：UI 任务先定一种主材质 + CSS 参数，
  // 避免模型默认走「白底 + 圆角 + 浅灰边框」的通用模板。
  const matMount = await loadMaterialMount(requirement, { language: useSkillsStore().language });
  const withMat = matMount.block
    ? withUi.replace("\n【用户需求】", `\n${matMount.block}\n\n【用户需求】`)
    : withUi;
  // Logo 设计（logo_design）：标志类任务接管，先定方向、过纯黑与小尺寸，再交纯矢量 SVG 四套变体。
  const logoMount = await loadLogoMount(requirement);
  const withLogo = logoMount.block
    ? withMat.replace("\n【用户需求】", `\n${logoMount.block}\n\n【用户需求】`)
    : withMat;
  // MWG：网页/大屏类任务把现代 Web 规范挂给编码角色（焦点管理、原生 dialog、reduced-motion、flex/grid、button 可点）。
  const mwgMount = await loadModernWebMount(requirement, { language: useSkillsStore().language });
  const withMwg = mwgMount.block
    ? withLogo.replace("\n【用户需求】", `\n${mwgMount.block}\n\n【用户需求】`)
    : withLogo;
  if (logoMount.log.length) {
    const ilog = useLogStore();
    for (const line of logoMount.log) ilog.push("SKILL", line);
  }
  if (mwgMount.log.length) {
    const ilog = useLogStore();
    for (const line of mwgMount.log) ilog.push("SKILL", line);
  }
  if (matMount.log.length) {
    const ilog = useLogStore();
    for (const line of matMount.log) ilog.push("SKILL", line);
  }
  if (uiMount.log.length) {
    const ilog = useLogStore();
    for (const line of uiMount.log) ilog.push("SKILL", line);
  }
  // 点名已安装技能（@ 可在句中）：此前 parse 只认开头，句子里的 @tdd / @grilling 全部失效。
  const knownSkills = useSkillsStore().list.map((s) => s.name);
  const tagged = await loadTaggedSkillBlock(requirement, knownSkills);
  const withTagged = tagged.block
    ? withMwg.replace("\n【用户需求】", `\n${tagged.block}\n\n【用户需求】`)
    : withMwg;
  if (tagged.log.length) {
    const ilog = useLogStore();
    for (const line of tagged.log) ilog.push("SKILL", line);
  }
  // skillRoute.json 自动命中（没打 @ 也能命中第三方技能）
  const routedMount = await loadRoutedSkillBlock(requirement, knownSkills);
  const withRouted = routedMount.block
    ? withTagged.replace("\n【用户需求】", `\n${routedMount.block}\n\n【用户需求】`)
    : withTagged;
  if (routedMount.log.length) {
    const ilog = useLogStore();
    for (const line of routedMount.log) ilog.push("SKILL", line);
  }
  const out = anchor ? withRouted + "\n" + anchor : withRouted;
  if (!lite || out.length <= WEB_SINGLE_MSG_BUDGET) return out;
  // 首轮超预算：退回「身份 + 铁律 + 需求」最小内核（去掉 RAG / 增强 / 自举 / 续写锚点），
  // 任务规格能塞下就保留。否则网页 AI 会收到 Part 1/4 ~ 4/4 的碎片，答非所问。
  const rawCore = liteProtocol(requirement, siteId ?? "", "");
  const core = isPlainWebMode() ? rawCore : `${creedBlock(true)}\n\n${rawCore}`;
  // 技能正文被预算砍掉时，至少把「必须/禁止/图标资源」这类硬约束行捞回来：
  // 真机 14354 → 317 字那次，连「单文件 / 离线 / 图标」都没发出去，产物必然不合规。
  const hardRules = extractHardRules(
    [mount.block, uiMount.block, matMount.block, tagged.block, routedMount.block]
      .filter(Boolean)
      .join("\n"),
    core,
  );
  const compact = fitProtocolBudget(core, specBlock, WEB_SINGLE_MSG_BUDGET, hardRules);
  useLogStore().push(
    "WEB",
    `首轮协议 ${out.length} 字超出单条预算（${WEB_SINGLE_MSG_BUDGET}），已压缩为 ${compact.length} 字整条发送${
      hardRules ? `（保留技能硬约束 ${hardRules.split("\n").length - 1} 条）` : ""
    }`,
    "warn",
  );
  return compact;
}

/** 剪贴板内容是否与代码块吻合（忽略空白，取前 40 字比对，防止误用用户剪贴板里的其他内容） */
export function sameCodeish(a: string, b: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, "");
  const x = squash(a);
  const y = squash(b);
  if (x.length < 20 || y.length < 20) return false;
  const head = (s: string) => s.slice(0, Math.min(40, s.length));
  return y.includes(head(x)) || x.includes(head(y));
}

/** Project RAG：analyze → 副大脑/启发式选文件 → readProjectFiles → 生成上下文块 */
export async function ragContextBlock(root: string, requirement: string): Promise<string> {
  const log = useLogStore();
  let analysis;
  try {
    analysis = await api.analyzeProject(root);
  } catch {
    return ""; // 项目不可读：当作全新项目，不注入历史代码
  }
  if (analysis.files.length === 0) {
    // V6.3 空项目状态可视化：检测到空项目 → 明确告知已启用全新生成模式（双通道：日志 + 思考轨迹）
    log.push("SYS", "[系统] 检测到空项目，已启用全新生成模式", "info");
    try {
      void emit("plugin://trace", {
        action: "[系统] 检测到空项目，已启用全新生成模式",
        icon: "🧠",
        status: "success",
      } satisfies {
        action: string;
        icon: string;
        status: "success";
      });
    } catch {
      // 思考轨迹无监听者时静默（打点失败不影响主流程）
    }
    return "";
  }

  // 小项目：直接全量注入，不麻烦副大脑
  if (analysis.totalBytes <= RAG_FULL_BYTES) {
    try {
      const bundle = await api.readProjectFiles(root, analysis.files.map((f) => f.path));
      log.push(
        "RAG",
        `已注入项目全部 ${bundle.files.length} 个源文件（${(bundle.totalBytes / 1024).toFixed(1)} KB）作为修改基础`,
      );
      return renderContext(bundle.files, bundle.truncated);
    } catch {
      return "";
    }
  }

  // 大项目：先用本地代码块语义索引，未命中才让副大脑按「目录树+签名」点名。
  let selected: string[] = [];
  try {
    const indexed = await api.searchProjectCode(root, requirement, 8);
    if (indexed.files.length) {
      selected = indexed.files;
      const cache = indexed.cacheHit ? "缓存复用" : "增量建索引";
      log.push(
        "RAG",
        `语义索引命中 ${selected.length} 个文件：${selected.join("、")}（${indexed.indexedFiles} 文件 / ${indexed.indexedChunks} 块，${cache}）`,
        "ok",
      );
    }
  } catch {
    // 索引不可用时沿用原副大脑与启发式链路
  }
  if (!selected.length) {
    const tree = analysis.files
      .map((f) => {
        const sigs = f.signatures.slice(0, 12).map((s) => `  - ${s}`).join("\n");
        return `${f.path} (${(f.bytes / 1024).toFixed(1)} KB)${sigs ? `\n${sigs}` : ""}`;
      })
      .join("\n");
    const candidates = analysis.files.map((f) => f.path);
    try {
      const r = await api.selectProjectFiles(requirement, tree.slice(0, 6000), candidates);
      if (r.usedBrain && r.files.length) {
        selected = r.files;
        log.push("RAG", `副大脑已点名 ${r.files.length} 个相关文件：${r.files.join("、")}`, "ok");
      }
    } catch {
      // 选文件是辅助能力，静默降级
    }
  }
  if (!selected.length) {
    selected = heuristicSelect(requirement, analysis.files);
    log.push("RAG", `语义索引与副大脑未点名，按关键词启发式选中 ${selected.length} 个文件：${selected.join("、")}`, "warn");
  }
  // 预算内收敛：超出 96 KB 的按顺序截断
  const sizeOf = new Map(analysis.files.map((f) => [f.path, f.bytes]));
  let total = 0;
  selected = selected.filter((p) => {
    const b = sizeOf.get(p) ?? 0;
    if (total + b > RAG_BUDGET_BYTES && total > 0) return false;
    total += b;
    return true;
  });
  if (!selected.length) return "";
  try {
    const bundle = await api.readProjectFiles(root, selected);
    return renderContext(bundle.files, bundle.truncated);
  } catch {
    return "";
  }
}

/** 本地启发式：需求里出现的标识符/文件名命中的文件优先，无命中时保底 main 入口 */
export function heuristicSelect(requirement: string, files: Array<{ path: string; bytes: number; signatures: string[] }>): string[] {
  const req = requirement.toLowerCase();
  const scored = files.map((f) => {
    let score = 0;
    const stem = (f.path.split("/").pop() ?? "").replace(/\.[^.]+$/, "").toLowerCase();
    if (stem && stem.length >= 2 && req.includes(stem)) score += 3;
    for (const sig of f.signatures) {
      const m = /([A-Za-z_][A-Za-z0-9_]{3,})/.exec(sig.replace(/^class |^struct |^enum /, ""));
      if (m && req.includes(m[1].toLowerCase())) score += 2;
    }
    return { path: f.path, score };
  });
  const hits = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).map((s) => s.path);
  if (hits.length) return hits.slice(0, 8);
  const main = files.find((f) => /(^|\/)main\.(cpp|cc|cxx)$/.test(f.path));
  return main ? [main.path] : [files[0].path];
}

/** 把选中的源码渲染成「现有项目代码」上下文块 */
export function renderContext(files: Array<{ path: string; code: string }>, truncated: boolean): string {
  if (!files.length) return "";
  const parts = files.map((f) => `===== ${f.path} =====\n${f.code.trimEnd()}`);
  return [
    "",
    `【现有项目代码】以下是当前项目的 ${files.length} 个源文件。请在它们的基础上实现新需求：`,
    "- 修改已有文件：输出该文件的完整新内容，并在代码块第一行标注 // filename=原路径",
    "- 新建文件：同样标注 // filename=src/xxx.cpp（或 .h）",
    "- 没有变化的文件不要重复输出",
    truncated ? "（源码过长，末尾已被平台截断；未展示的文件视为无需修改）" : "",
    "",
    ...parts,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 纠正指令该用哪种语言。
 *
 * 旧调用直接取 useSkillsStore().language —— 技能停在 C++ 时，用户改成「生成 PDF 报告」，
 * 网页仍会收到「只输出 ```cpp 代码块」的纠正指令，于是网页回
 * 「错误：你没有输出代码块。请严格按照要求，只输出 ```cpp」然后三轮全空（2026-11-18 真机实测）。
 *
 * 优先级：本次任务判定的交付形态（web/mobile/dashboard → html）→ 需求原文里的产物线索
 * （pdf/报告/网页/看板 → html）→ 意图语言 → 最后才回退当前技能语言。
 */
export function webPromptLang(
  intent: { language?: string; ui_type?: string } | null | undefined,
  skillLang: string | undefined,
  rawText = "",
): string {
  const ui = (intent?.ui_type ?? "").trim().toLowerCase();
  if (ui === "web" || ui === "mobile" || ui === "dashboard") return "html";
  if (/(pdf|报告|网页|h5|html|看板|大屏|仪表盘)/i.test(rawText)) return "html";
  const l = (intent?.language ?? "").trim().toLowerCase();
  if (l) return l;
  return (skillLang ?? "").trim().toLowerCase();
}

/** 没抓到代码块时的纠正指令（原样发给网页，不改写、不解释）。
 *  按当前目标语言动态生成：H5 强制要求 ```html、Python 要求 ```python、C++ 默认 ```cpp，
 *  绝不再写死 C++（否则 H5 任务收到「只输出 cpp」的误导指令，反复重试永远抓不到）。 */
export function noCodePrompt(lang: string | undefined): string {
  // 防御性清洗：语言串可能带首尾空白（如 " html "），.trim() 后才不会落入默认 cpp 分支
  const l = (lang || "").trim().toLowerCase();
  if (l === "html" || l === "h5") {
    return "错误：你没有输出代码块。请严格按照要求，只输出 ```html 代码块（<!DOCTYPE html> 开头，含完整 </html> 闭合）！";
  }
  if (l === "python" || l === "py") {
    return "错误：你没有输出代码块。请严格按照要求，只输出 ```python 代码块！";
  }
  return "错误：你没有输出代码块。请严格按照要求，只输出 ```cpp 代码块！";
}

/** 内置 RPA 连续 N 次检测不到代码块即呼叫 Scrapling 外部引擎接管 */
export const SCRAPLING_STRIKES = 3;
/** Scrapling 接管冷却（毫秒）：离线引擎不反复刷屏 */
export const SCRAPLING_COOLDOWN_MS = 15_000;

/** 多智体辩论回传模板：审查员意见 + 原始报错，要求主脑参考后重写 */
export function debatePrompt(advice: string, error: string, round: number, max: number): string {
  // 专业 / 儿童模式：只递报错，不附审查意见格式、不附环境铁律（用户要求不要前置提示词）。
  if (isPlainWebMode()) {
    return ["【编译错误】", error, "", "请直接修复并用完整代码块重新输出。"].join("\n");
  }
  return [
    envRules(),
    `【第 ${round}/${max} 轮圆桌辩论】审查员检查了你的代码和报错，认为问题在这里：`,
    advice,
    "",
    "【原始报错】",
    error,
    "",
    "请参考审查员的意见修正（不要推倒重来、不要忽略审查意见）。",
    "按【错误分析】【修复方案】两段说明后，再输出完整的 ```cpp 代码块。",
  ].join("\n");
}

/** 编译/探针失败回传模板：自动区分 INTERNAL_ERROR 与普通错误；
 *  角色技能挂载时附上交付标准提醒（修复闭环：告诉 AI 违反了哪条 success_metrics）
 *  patchFeedback：上一轮 SEARCH/REPLACE 补丁未命中时，把失败原因（NOT_FOUND / AMBIGUOUS）
 *  原样回喂，让模型调整锚点而不是推倒整份代码重写。 */
export function failurePrompt(detail: string, structuredBlock = "", patchFeedback = ""): string {
  // 专业 / 儿童模式：不叠任何平台模板，只把编译器原话递回去。网页 AI 看到报错会自己重写，
  // 补丁格式 / 反思模板 / 角色交付标准 / 环境铁律都属于开发者模式的能力，这里一概不发。
  if (isPlainWebMode()) {
    const lang = useSkillsStore().language;
    const fence = lang === "html" ? "html" : lang === "python" ? "python" : "cpp";
    return [
      "【编译错误】",
      detail,
      "",
      kidStyleRule(lang),
      `修复后用完整 \`\`\`${fence} 代码块重新输出，代码块外不要写解释。`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const lower = detail.toLowerCase();
  const internalError =
    lower.includes("internal compiler error") ||
    lower.includes("ice in") ||
    lower.includes("fatal error (frontend)") ||
    lower.includes("please submit a bug report");
  const prefix = internalError
    ? "【编译器内部错误】上一次代码触发了 g++ 内部崩溃（这不是你的错，但说明你的系统 API 调用方式过于复杂）。"
    : "【编译失败】你的代码报错了，详情如下：";
  const tail = internalError
    ? "请简化系统 API 调用方式（减少一次调用的系统库数量、避免复杂宏拼接），然后按下方【补丁格式】仅输出报错区域的 SEARCH/REPLACE 补丁块。"
    : "请仔细分析原因，按下方【补丁格式】仅输出针对报错区域的最小补丁；不要输出整份源码。";
  // 探针判定乱码时的极端兜底：大模型偶尔不听话，最省事的解法是全英文输出
  const garbledFallback = detail.includes("PROBE_GARBLED")
    ? "【极端模式 · 乱码兜底】你的代码在 Windows 控制台出现了严重乱码。如果改完仍有乱码，请立刻把所有中文提示语、游戏界面、输出文字全部替换为纯英文（如 Welcome to the game），绝对不要出现任何一个中文字符——全英文输出可以从根本上消除编码乱码。"
    : "";
  // 系统化根因调试（借鉴 systematic-debugging 的「证据 → 根因 → 验证 → 最小修复」）：
  // 逼 AI 先用报错证据定位真根因，再打最小补丁，杜绝「照着症状瞎改、改了又错」的来回烧轮。
  // 只在开发者模式生效；专业/儿童模式（isPlainWebMode）已在上面提前返回，只递编译器原话。
  const reflection = [
    "【输出格式强制要求（系统化根因调试，先定位后打补丁）】",
    "你必须严格按以下顺序输出，缺一不可：",
    "1. 【证据】逐字引用报错里最关键的一行（含文件/行号/符号名），并指出它落在代码的哪一处；不要复述整段报错。",
    "2. 【根因】用一句话说明真正导致失败的原因（不是表层症状）：若只是「某行语法错」，要说明为什么会写成这样（误用 API / 缺头文件或库 / 类型不匹配 / 变量未定义 / 括号不配对等）。",
    "3. 【验证思路】说明你凭什么判断这是根因（如报错行号正好落在该语句、未定义符号对应缺少的 include/库、类型不匹配对应某处声明）。",
    "4. 【最小修复】只改导致根因的必要位置，不顺带重写无关代码；说明改了什么、为什么这样改（不超过 5 行）。",
    "5. 针对每个需要修改的位置，输出一个 SEARCH/REPLACE 补丁块（可多个连续）。",
    "格式如下——下例只是格式示意，SEARCH 里的内容必须从真实文件逐字复制，绝对不要把示例文字抄进去：",
    "```text",
    "<<<<<<< SEARCH",
    "int main() {",
    "=======",
    "int main() {  // fixed",
    ">>>>>>> REPLACE",
    "```",
    "⚠ SEARCH 里只允许出现原文件里真实存在的代码行（含缩进、大小写、结尾分号），"
      + "绝不允许写中文说明、括号注释或「此处抄写…」这类占位文字——抄了占位文字补丁必然不命中，会白白浪费一轮。",
    "禁止输出整份 cpp 源码；平台会用 Rust 补丁算法把 SEARCH 精确/归一化匹配后局部替换。"
      + "如果你无法确定原文件的真实内容，就直接输出完整源码（一个完整代码块），不要硬凑补丁。",
    "如果你两次输出的补丁触发完全相同的编译错误，或补丁始终未命中，平台会判定你「罢工」并呼叫内部专家接管。",
  ].join("\n");
  const patchFeedbackBlock = patchFeedback
    ? [
        "【上一轮补丁未落地】",
        patchFeedback,
        "上一轮失败的典型原因是 SEARCH 抄了示例占位文字而不是真实代码。"
          + "这一轮要么把真实原文件里连续 2-3 行逐字抄进 SEARCH（前后多带一行上下文、缩进分号一字不差），"
          + "要么直接改为输出完整源码（一个完整代码块），二选一，不要重复上一次的写法。",
      ].join("\n")
    : "";
  // 角色闭环（身份 + 代码 + 报错 + 规则一起回传）：
  // 让 AI 知道自己是谁、违反了哪条规则，对照工作流 SOP 自查，而不是无头苍蝇式改错
  const skills = useSkillsStore();
  const info = skills.roleInfo;
  const identity = info
    ? `你现在是 ${info.role}。这是你的代码，它报错了，请严格遵守技能规则（含防秒退规则）重新修复。`
    : skills.currentTitle
      ? `你正在使用「${skills.currentTitle}」技能。这是你的代码，它报错了，请严格遵守技能规则（含防秒退规则）重新修复。`
      : "";
  const roleReminder = info?.successMetrics
    ? `【交付标准提醒】你（${info.role}）违反了交付标准：${info.successMetrics}。` +
      (info.workflow ? `请对照工作流 SOP「${info.workflow}」定位出错的步骤，` : "")
    : "";
  // ENV_RULES 永远放在 Prompt 最前面：模型先看到环境约束，再看报错
  return [envRules(), requirementContractBlock(detail), identity, prefix, structuredBlock, detail, garbledFallback, patchFeedbackBlock, reflection, tail, roleReminder]
    .filter(Boolean)
    .join("\n");
}


/** 对账间隔：5 秒足够快（页面导航后 5 秒内恢复接管），又不至于刷屏 */
export const TAKEOVER_CHECK_MS = 5000;
/**
 * 需求分析的硬超时。
 * 主脑通道返回空 content → 自动降级免费池 → 免费池三次失败，这条链在真机上能挂 100 秒
 * （12-06 06:12→06:14）。分析只是给出语言/形态/槽位的增强信息，超时完全可以按本地规则继续，
 * 绝不能把「用户已经按下发送」的需求扣在这儿不放。
 */
export const ANALYZE_TIMEOUT_MS = 8000;

/**
 * 可自愈的瞬态失败判定：抓取超时、断流、派发失败、格式误判等，
 * 都应当自动重试，绝不能让任务静默中止或退回手动模式。
 */
export function isTransientFailure(status: string): boolean {
  if (/已重试/.test(status)) return false; // 轮次耗尽属确定性失败，重试无意义
  return /超时|timeout|中断|未确认接收|未找到输入框|网页未接收|路由派发失败|网络|连接失败|未输出代码|格式|截断|抓取/i.test(
    status,
  );
}

/**
 * 副大脑「超时 / 网关未响应」判定：属于外部网络瞬态，绝不是代码受损。
 * 命中后必须静默跳过专家救场（不弹「网关未启动」、不触发自愈改码），
 * 让网页主脑继续修复，绝不能因为大脑超时把整条流水线卡死。
 */
export function isBrainTimeoutNote(note: string): boolean {
  return /超时|timeout|timed out|未响应|408|504/i.test(note);
}

/**
 * 🥢 双保险·自动预读本地文件：从用户输入中提取所有 Windows 绝对路径，
 * 自动读取文本文件内容并拼接到 Prompt 前面，避免大模型反问用户要内容。
 *
 * 匹配规则：D:\xxx\yyy.zzz 或 C:/xxx/yyy.zzz，去掉首尾引号。
 * 读取失败/二进制文件/超大文件 → 静默跳过，不阻断主流程。
 */
export async function autoPrefetchLocalFiles(text: string): Promise<string> {
  // 匹配 Windows 绝对路径（盘符 + 冒号 + 反斜杠/正斜杠 + 非空白字符）
  // 允许路径内出现空格/中文，但遇到换行/引号即截断
  const pathRegex = /[A-Za-z]:[\\\/][^\r\n"'`<>|]+/g;
  const matches = text.match(pathRegex);
  if (!matches || matches.length === 0) return text;

  // 去重 + 去掉首尾可能的引号/标点
  const paths = Array.from(
    new Set(
      matches.map((p) => p.replace(/[，。！？、；："'`]+$/g, "").replace(/^["'`]+/, "")),
    ),
  );

  const contents: string[] = [];
  for (const path of paths) {
    try {
      const preview = await api.previewLocalFile(path);
      // 只处理文本类文件（含代码、配置、文档），二进制（图片等）跳过
      if (preview.kind === "text" && preview.text != null && preview.text.length > 0) {
        const suffix = preview.truncated ? `（已截断，共 ${preview.bytes} 字节）` : "";
        contents.push(
          `【系统自动读取本地文件：${preview.name}】\n路径：${preview.path}\n内容如下：\n\`\`\`\n${preview.text}\n\`\`\`${suffix}`,
        );
      }
    } catch {
      // 读取失败（路径不存在/权限不足）→ 静默跳过，让主流程/大模型自行处理
    }
  }

  if (contents.length === 0) return text;
  // 把所有预读到的文件内容拼在用户原始需求前面
  return contents.join("\n\n") + "\n\n【用户原始需求】\n" + text;
}
