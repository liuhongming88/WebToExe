//
// 情境参谋（Mode Scout）：把"当前是什么模式 + 用户这句要什么 + 该走哪条通道"
// 收敛成一份结构化情境包，交给主脑决策。
//
// 设计原则：只观察、只建议，不派单、不执行（permissions 全 false）。
// 为什么需要它：模式判断原本散落在 agent.ts 各处的 if 分支（儿童硬拦截、
// devmode.enabled、网页/API 判定），是隐式规则、彼此不知情；收敛成一位
// 参谋后，主脑每次都能拿到同一份口径，避免"儿童模式跑出黑框控制台"
// 或"专业模式偷偷走 API"这类串味。
//
// 另一件事：岗位派活的模型选择不再靠猜 —— rankProviders() 用网关的
// 实时健康度（score / success_rate / latency_ms / exhausted）排序，
// 由 dispatchJobModels() 把最健康的模型分给最吃质量的岗位。

export type PlatformMode = "child" | "pro" | "dev" | "flow";

export type ScoutRoute = "chat-only" | "webchat-pipeline" | "dev-team";

export type ScoutChannel = "chat" | "webchat" | "gateway-api";

export type TaskClass = "chat" | "simple" | "complex" | "play";

export interface ScoutInput {
  mode: PlatformMode;
  /** 用户这一句原文 */
  text: string;
  /** 网页通道是否可用（限流/验证码/掉线时为 false） */
  webHealthy?: boolean;
}

export interface ScoutBrief {
  mode: PlatformMode;
  channel: ScoutChannel;
  taskClass: TaskClass;
  route: ScoutRoute;
  /** 给主脑的一句话情境说明（可直接拼进派发文本） */
  note: string;
  /** 该模式下的硬约束，逐条可验收 */
  constraints: string[];
  /** 是否必须先把需求问清楚再做（开发者模式的复杂需求 = true） */
  mustClarify: boolean;
  /** 建议先问用户的那个问题（mustClarify=true 且参谋给了具体问题时才有） */
  clarifyQuestion?: string;
}

/** 复杂任务信号：多模块、带业务、带数据、带界面体系 */
const COMPLEX_RE =
 /(系统|平台|管理|后台|大屏|看板|仪表盘|多模块|登录|权限|数据库|接口|对接|部署|重构|升级|整套|完整项目|小程序|商城|ERP|CRM)/i;

/** 好玩/小工具信号：单文件、无业务、可一次生成 */
const SIMPLE_RE =
 /(贪吃蛇|俄罗斯方块|计算器|时钟|秒表|便签|待办|抽奖|转盘|打地鼠|扫雷|2048|拼图|音乐播放|图片查看)/i;

/** 闲聊信号：问候、感想、谢谢、问你是谁 */
const CHAT_RE =
 /^(你好|您好|hi|hello|在吗|在不在|谢谢|谢了|好的|行|嗯|ok|收到|你是谁|你能做什么|测试|test)/i;

function isComplex(text: string): boolean {
  return COMPLEX_RE.test(text);
}

function isSimple(text: string): boolean {
  return SIMPLE_RE.test(text);
}

function isChat(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  // 短句 + 命中问候词才算闲聊，避免「你好，帮我写个贪吃蛇」被误判成闲聊
  if (t.length <= 12 && CHAT_RE.test(t)) return true;
  return CHAT_RE.test(t) && !COMPLEX_RE.test(t) && !SIMPLE_RE.test(t) && t.length <= 20;
}

/**
 * 生成情境包。纯函数：同样的输入永远得到同样的输出，方便测试与回放。
 * 顺序：模式优先于文本 —— 儿童模式下无论说什么都是玩，这是硬拦截。
 */
export function scoutBrief(input: ScoutInput): ScoutBrief {
  const { mode, text, webHealthy = true } = input;

  // 儿童模式：玩优先，视觉一票否决
  if (mode === "child") {
    return {
      mode,
      channel: "webchat",
      taskClass: "play",
      route: "webchat-pipeline",
      note: "现在儿童模式：产物是孩子能玩的游戏，颜色要亮、按钮要大，绝不能出现黑框控制台或成人术语。",
      constraints: [
        "马卡龙/果冻色系，高对比",
        "按钮与文字明显放大（按钮 ≥ 48px）",
        "无广告、无弹窗、无付费引导",
        "界面好看一票否决：丑就不交付",
      ],
      mustClarify: false,
    };
  }

  // 心流模式：只留一条绿色胶囊，不打扰
  if (mode === "flow") {
    return {
      mode,
      channel: webHealthy ? "webchat" : "gateway-api",
      taskClass: isChat(text) ? "chat" : "simple",
      route: isChat(text) ? "chat-only" : "webchat-pipeline",
      note: "现在心流模式：用户只想「提需求 → 编译成功 → 运行」，隐藏代码与日志，过程不打扰。",
      constraints: ["不展示代码/日志", "只在成功或失败时出一行结果"],
      mustClarify: false,
    };
  }

  // 开发者模式：最专业的事 —— 需求吃透，再交团队
  if (mode === "dev") {
    return {
      mode,
      channel: "gateway-api",
      taskClass: isChat(text) ? "chat" : "complex",
      route: isChat(text) ? "chat-only" : "dev-team",
      note: "现在开发者模式：要的是能落地的软件，不是解释。先把需求分析透彻（形态/输入输出/验收标准/边界），再交团队实操。",
      constraints: [
        "完整可用代码，禁止 TODO/占位",
        "编译必须通过，产物必须能运行",
        "验收标准逐条核对，缺一条不算完成",
        "岗位分工：需求→编码→质检→修复",
      ],
      mustClarify: !isChat(text) && isComplex(text),
    };
  }

  // 专业模式：白嫖通道 —— 一般问题网页聊天解决
  const chat = isChat(text);
  const complex = isComplex(text);
  const simple = isSimple(text);
  return {
    mode: "pro",
    channel: webHealthy ? "webchat" : "gateway-api",
    taskClass: chat ? "chat" : complex ? "complex" : simple ? "simple" : "simple",
    // 专业模式默认走网页直线；复杂需求给出 dev-team 路线，由主流程征询用户后真升级
    route: chat ? "chat-only" : complex ? "dev-team" : "webchat-pipeline",
    note: chat
      ? "现在专业模式：用户在闲聊/问问题，直接用网页 AI 正常对话回答，不建项目、不落盘、不编译。"
      : complex
        ? "现在专业模式（网页白嫖）：这是复杂需求。先问清关键要素并出方案，再由用户确认是否升级到开发者团队实操。"
        : "现在专业模式（网页白嫖）：这是单文件小需求，直接让网页 AI 出码，抓取后编译交付即可。",
    constraints: [
      "不建项目、不落盘、不编译的条件：纯聊天/知识问答",
      complex ? "复杂需求必须先出方案再动手" : "单文件需求可直接出码编译",
      "网页不可用时自动切网关 API，不许死等",
    ],
    mustClarify: complex,
  };
}

/**
 * 模式判定唯一入口：开发者 > 儿童 > 专业（flow 由调用方显式给）。
 * 以前 employee 的 @情境 与 agent 主流程各写一套三元表达式，容易出现同一句话两份口径。
 */
export function resolvePlatformMode(devEnabled: boolean, kidEnabled: boolean): PlatformMode {
  return devEnabled ? "dev" : kidEnabled ? "child" : "pro";
}

/**
 * 情境简报统一入口：@情境（employee）与主流程（agent）都走这里，
 * 避免一处漏传 webHealthy、另一处默认 true 导致同一句话给出不同通道建议。
 */
export function scoutBriefFor(input: {
  text: string;
  devEnabled: boolean;
  kidEnabled: boolean;
  webHealthy?: boolean;
  /** 显式模式（如 flow）优先于开关推导 */
  mode?: PlatformMode;
}): ScoutBrief {
  const mode = input.mode ?? resolvePlatformMode(input.devEnabled, input.kidEnabled);
  return scoutBrief({ mode, text: input.text, webHealthy: input.webHealthy });
}

/** 网关健康度（对应 ProviderHealthItem 的最小子集，便于纯函数测试） */
export interface ProviderHealthLike {
  id: string;
  name?: string;
  score: number | null;
  success_rate: number;
  latency_ms: number;
  state: string;
  exhausted?: boolean;
  /**
   * true = 极客保险箱用户私有节点（自带 Key / 可能计费），false = 内置免费池节点。
   * 岗位分派必须与网关 auto 同口径：未授权付费渠道时私有节点一律不进候选，
   * 否则会把活派给欠费/无效的付费 Key（实测硅基流动 402 余额不足 → 岗位直接 502）。
   */
  private?: boolean;
}

/**
 * 按"能用优先、质量其次、速度第三"排序渠道。
 * 排除：state=degraded（正在冷却）、exhausted=true（额度打光）、score=null（评分不可用）。
 */
export function rankProviders(list: ProviderHealthLike[]): ProviderHealthLike[] {
  return [...list]
    .filter((p) => !p.exhausted && p.state !== "degraded" && p.score !== null)
    .sort((a, b) => {
      const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
      if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
      const rateDiff = b.success_rate - a.success_rate;
      if (Math.abs(rateDiff) > 0.001) return rateDiff;
      return a.latency_ms - b.latency_ms;
    });
}

/**
 * 选择理由（人类可读）：分派日志必须能解释「为什么把活给这个渠道/模型」，
 * 否则用户只看到结果、不知道平台有没有真的按速度质量在选。
 */
export function jobModelReason(p: ProviderHealthLike): string {
  const name = p.name || p.id;
  const rate = `${Math.round(p.success_rate * 100)}%`;
  const lat = p.latency_ms >= 1000 ? `${(p.latency_ms / 1000).toFixed(1)}s` : `${p.latency_ms}ms`;
  const score = p.score === null ? "-" : String(Math.round(p.score));
  return `${name}（成功率 ${rate} · 延迟 ${lat} · 健康分 ${score}）`;
}

/** 岗位强度档位：strong = 强制用强模型（架构/修复），normal = 普通模型，economy = 便宜模型。 */
export type JobTier = "strong" | "normal" | "economy";

export interface JobSpec {
  /** 岗位 id（coder / fixer / reviewer / chat …） */
  id: string;
  /** 质量权重：1 = 最吃质量（编码），0 = 只要能用（闲聊） */
  qualityWeight: number;
  /** L6 档位：声明后会按档位分池，不再全局轮转（Architect/Healer 必须是 strong） */
  tier?: JobTier;
}

/** 强模型池的入选带宽：与榜首健康分差距在此以内视为同一梯队。 */
export const STRONG_TIER_GAP = 1.5;

/**
 * 强模型池（L6 心智升级）：健康分头部集群，上限为可用渠道数的 1/3，至少 1 家。
 * 头部带宽用 STRONG_TIER_GAP 而不是固定名次，避免渠道抖动时把强模型挤出去。
 */
export function strongProviderPool(list: ProviderHealthLike[]): ProviderHealthLike[] {
  const ranked = rankProviders(list);
  if (ranked.length === 0) return [];
  const topScore = ranked[0].score ?? 0;
  const head = ranked.filter((p) => (p.score ?? 0) >= topScore - STRONG_TIER_GAP);
  // 健康分只反映「能不能连通」，不反映「脑子够不够」：flash-lite / free / mini / nano
  // 这类廉价型号分数照样 1000，真机实测把修复活派给 sensenova-6.8-flash-lite 直接产
  // BAD_ARGS。强池先按型号名排除廉价档，排空了才退回纯健康分头部。
  const cheap = /(lite|free|mini|tiny|nano|small|flash-lite|turbo)/i;
  const headStrong = head.filter((p) => !cheap.test(`${p.name ?? ""} ${p.id ?? ""}`));
  let picked = headStrong;
  if (!picked.length) {
    // 真机二次教训：免费池（nemotron:free）健康分虚高到榜首，头部全是廉价档时，
    // 不能退回「谁分高用谁」——到付费强模型里挑最优，架构/修复绝不派给 free/lite。
    const paid = ranked.filter(
      (p) =>
        !/free/i.test(`${p.name ?? ""} ${p.id ?? ""}`) &&
        !/(lite|flash-lite|mini|nano|tiny|small)/i.test(`${p.name ?? ""} ${p.id ?? ""}`),
    );
    picked = paid.length ? paid : head;
  }
  const cap = Math.max(1, Math.ceil(ranked.length / 3));
  return picked.slice(0, Math.max(1, Math.min(cap, picked.length)));
}

/**
 * 把最健康的渠道模型分给岗位：
 * - 质量权重最高的岗位拿排名第一的渠道（编码/修复不能将就）；
 * - 其余岗位轮转分配，天然把请求摊到不同 provider，避开单家 provider 的 quota 限流。
 * - 渠道不够时循环复用（不会让某岗位没模型）。
 * 返回 jobId → 模型名；没有任何可用渠道时返回空对象（调用方沿用网关 auto）。
 */
export function dispatchJobModels(
  jobs: JobSpec[],
  providers: ProviderHealthLike[],
  modelsOf: (p: ProviderHealthLike) => string[],
): Record<string, string> {
  const ranked = rankProviders(providers).filter((p) => modelsOf(p).length > 0);
  if (ranked.length === 0) return {};

  // 没声明档位：保持 V8.6 的全局轮转（质量权重高的先挑最好渠道）。
  if (!jobs.some((j) => j.tier)) {
    const out: Record<string, string> = {};
    const sortedJobs = [...jobs].sort((a, b) => b.qualityWeight - a.qualityWeight);
    sortedJobs.forEach((job, i) => {
      const provider = ranked[i % ranked.length];
      out[job.id] = modelsOf(provider)[0];
    });
    return out;
  }

  // 声明档位（L6）：强岗只在强模型池里挑，普通/便宜岗不许占用强池。
  const out: Record<string, string> = {};
  const strong = strongProviderPool(ranked).filter((p) => modelsOf(p).length > 0);
  const strongIds = new Set(strong.map((p) => p.id));
  const rest = ranked.filter((p) => !strongIds.has(p.id));
  const tail = [...ranked].reverse();
  const normalPool = rest.length ? rest : ranked;

  const strongJobs = [...jobs]
    .filter((j) => j.tier === "strong")
    .sort((a, b) => b.qualityWeight - a.qualityWeight);
  strongJobs.forEach((job, i) => {
    const pool = strong.length ? strong : normalPool;
    out[job.id] = modelsOf(pool[i % pool.length])[0];
  });

  const normalJobs = [...jobs]
    .filter((j) => j.tier !== "strong")
    .sort((a, b) => b.qualityWeight - a.qualityWeight);
  normalJobs.forEach((job, i) => {
    const pool = job.tier === "economy" ? tail : normalPool;
    out[job.id] = modelsOf(pool[i % pool.length])[0];
  });

  return out;
}

// ─────────────────────────────────────────────────────────────
// 第二层：让参谋自己思考
//
// 上面 scoutBrief() 是查表，只能覆盖写死的模式；真实需求千变万化，
// 所以真正的结论必须由模型读完上下文后自己推。规则层只保留一个作用：
// 模型不可用、超时、返回不合法时兜底，保证参谋永远不会拖垮主流程。
// ─────────────────────────────────────────────────────────────

/** 参谋读取的上下文：它据此自己判断，而不是套模板 */
export interface ScoutContext {
  mode: PlatformMode;
  text: string;
  /** 当前项目名（无项目时为空） */
  projectName?: string;
  /** 项目里已有源码文件数（>0 说明是改造而非新建） */
  projectFiles?: number;
  /** 最近几轮对话摘要（让参谋知道用户前面已经说过什么） */
  recentTurns?: string[];
  /** 网页通道是否可用 */
  webHealthy?: boolean;
  /** 网关渠道健康度（参谋据此判断此刻该走哪条通道） */
  providers?: ProviderHealthLike[];
  /** 已装技能名（参谋据此判断有没有现成能力可用） */
  skills?: string[];
}

export interface ScoutThought {
  brief: ScoutBrief;
  /** 参谋的推理过程（给用户看，不是模板） */
  reasoning: string;
  /** model = 模型自己想的；rule = 模型失灵时本地兜底 */
  source: "model" | "rule";
  /** 模型建议先问用户的问题（可为空） */
  clarifyQuestion?: string;
}

/** 注入式对话调用，便于测试不真发请求 */
export interface ScoutChat {
  (messages: Array<{ role: string; content: string }>, maxTokens: number, model?: string): Promise<string>;
}

const SCOUT_SYSTEM = [
  "你是软件工厂的「情境参谋」。你的职责不是套模板，而是读完上下文后自己判断：",
  "用户这句话到底要什么、该走哪条通道、有什么必须守住的边界。",
  "",
  "判定要点（自行权衡，不要机械套用）：",
  "- 儿童模式：产物必须是孩子能玩的、好看的；任何成人化/技术化产物都不合格。",
  "- 专业模式：算力是白嫖的网页 AI。闲聊/知识问题直接对话解决，不建项目；",
  "  单文件小需求可直接出码编译；带业务/多模块/要界面体系的复杂需求，先探讨出方案再动手。",
  "- 开发者模式：用户要的是能落地的软件，不是解释。复杂需求先吃透（形态/输入输出/验收标准/边界），",
  "  再交团队分工实操；一句话的小改动不必上纲上线。",
  "- 若判断需要先问用户（信息不足以定验收标准），必须只给一个最关键的问题，不要罗列。",
  "",
  "只输出 JSON，不要任何解释文字，字段如下：",
  '{"task_class":"chat|simple|complex|play","route":"chat-only|webchat-pipeline|dev-team",',
  ' "channel":"chat|webchat|gateway-api","must_clarify":true/false,',
  ' "clarify_question":"","constraints":["最多3条，只写这份需求真正会违规的点，没有就留空数组"],',
  ' "reasoning":"你怎么得出这个结论的，2-4句，说人话"}',
].join("\n");

const TASK_CLASSES: TaskClass[] = ["chat", "simple", "complex", "play"];
const ROUTES: ScoutRoute[] = ["chat-only", "webchat-pipeline", "dev-team"];
const CHANNELS: ScoutChannel[] = ["chat", "webchat", "gateway-api"];

/** 从模型输出里抠出第一个完整 JSON 对象（容忍 ```json 包裹与前后废话） */
function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 校验模型给的字段，非法值一律退回规则层结论（绝不把脏值传下去） */
function coerceBrief(raw: Record<string, unknown>, fallback: ScoutBrief): ScoutBrief | null {
  const taskClass = String(raw.task_class ?? "") as TaskClass;
  const route = String(raw.route ?? "") as ScoutRoute;
  const channel = String(raw.channel ?? "") as ScoutChannel;
  if (!TASK_CLASSES.includes(taskClass)) return null;
  if (!ROUTES.includes(route)) return null;
  if (!CHANNELS.includes(channel)) return null;

  const constraints = Array.isArray(raw.constraints)
    ? raw.constraints
        .map((c) => String(c ?? "").trim())
        .filter((c) => c.length > 0)
        .slice(0, 3)
    : [];

  return {
    mode: fallback.mode,
    channel,
    taskClass,
    route,
    note: String(raw.reasoning ?? "").trim() || fallback.note,
    constraints,
    mustClarify: raw.must_clarify === true,
  };
}

/**
 * 让参谋读上下文自己思考。
 * 失败一律回落到 scoutBrief（规则层），永远不抛错、不阻塞主流程。
 */
export async function askScout(
  ctx: ScoutContext,
  chat: ScoutChat,
  opts: { model?: string; maxTokens?: number } = {},
): Promise<ScoutThought> {
  const fallback = scoutBrief({ mode: ctx.mode, text: ctx.text, webHealthy: ctx.webHealthy });
  const lines: string[] = [];
  lines.push(`【当前模式】${ctx.mode}`);
  lines.push(`【用户原话】${ctx.text.slice(0, 800)}`);
  if (ctx.projectName) lines.push(`【当前项目】${ctx.projectName}（已有源码 ${ctx.projectFiles ?? 0} 个文件）`);
  if (ctx.recentTurns?.length) lines.push(`【最近对话】\n${ctx.recentTurns.slice(-4).join("\n")}`);
  if (ctx.skills?.length) lines.push(`【已装技能】${ctx.skills.slice(0, 12).join("、")}`);
  if (ctx.webHealthy === false) lines.push("【网页通道】当前不可用（限流/验证码/掉线），不要安排网页路线");
  if (ctx.providers?.length) {
    const top = rankProviders(ctx.providers).slice(0, 4);
    lines.push(
      `【网关渠道】${
        top.length
          ? top.map((p) => `${p.name || p.id}(分${p.score ?? "-"}·${Math.round(p.success_rate * 100)}%·${p.latency_ms}ms)`).join("；")
          : "此刻没有健康渠道"
      }`,
    );
  }

  try {
    const raw = await chat(
      [
        { role: "system", content: SCOUT_SYSTEM },
        { role: "user", content: lines.join("\n") },
      ],
      opts.maxTokens ?? 600,
      opts.model,
    );
    const obj = extractJsonObject(raw || "");
    if (!obj) {
      return { brief: fallback, reasoning: "参谋输出不是 JSON，按本地规则兜底。", source: "rule" };
    }
    const brief = coerceBrief(obj, fallback);
    if (!brief) {
      return { brief: fallback, reasoning: "参谋给的字段不合法，按本地规则兜底。", source: "rule" };
    }
    const clarifyQuestion = String(obj.clarify_question ?? "").trim();
    return {
      brief,
      reasoning: brief.note,
      source: "model",
      clarifyQuestion: brief.mustClarify ? clarifyQuestion || undefined : undefined,
    };
  } catch (e) {
    return {
      brief: fallback,
      reasoning: `参谋调用失败（${(e as Error)?.message ?? e}），按本地规则兜底。`,
      source: "rule",
    };
  }
}
