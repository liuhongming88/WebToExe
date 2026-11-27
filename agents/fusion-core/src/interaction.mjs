// 人机交互层：Agent 与用户之间的四种对话原语
//
// 为什么单独一层，而不是把"要不要继续"塞进权限门：
//   权限门只回答"能不能执行"，是一个布尔。但真实的交互有四种语义完全不同的诉求：
//     1) ask       —— 我缺信息，停下来问（答案是一段话或一个选项）
//     2) confirm   —— 我要做高危动作，先求确认（答案是准/不准）
//     3) authorize —— 我要碰目录外的东西，求授权（答案是一组路径，可能只批一部分）
//     4) takeover  —— 这一步只能人来干（登录、验证码、点确认），我等
//   把这四种混成一个 boolean 回调，模型就分不清"用户拒绝了"和"用户没回"，
//   也拿不到用户实际选了什么，接着就会瞎猜或卡死。
//
// 三条铁律（都是踩过的坑）：
//   · 没有桥 = 不能假装批。缺桥一律 UNAVAILABLE，绝不默认放行。
//   · 超时 ≠ 同意。超时按"跳过"处理，模型据此收尾，而不是一直等。
//   · 授权必须下沉校验：用户只批了 A，模型却要读写 A 之外的内容，就必须拒。

import { resolve, sep } from 'node:path';

/** 四种交互类型 */
export const KIND = Object.freeze({
  ASK: 'ask',
  CONFIRM: 'confirm',
  AUTHORIZE: 'authorize',
  TAKEOVER: 'takeover',
});

/**
 * 六种结果，注意 rejected / skipped / dropped 三者含义不同：
 *   rejected  = 用户明确说不（该换路，不该重试）
 *   skipped   = 用户没答（超时或主动跳过），可以按缺省继续，不能当同意
 *   dropped   = 桥上回来的东西不合法（结果不可用，按失败处理）
 */
export const OUTCOME = Object.freeze({
  ANSWERED: 'answered',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  SKIPPED: 'skipped',
  DROPPED: 'dropped',
  UNAVAILABLE: 'unavailable',
});

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

const isWin = process.platform === 'win32';

/** 路径归一：用于"是否被已授权目录覆盖"的判定 */
function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  let s = resolve(p.trim());
  while (s.length > 1 && (s.endsWith(sep) || s.endsWith('/'))) s = s.slice(0, -1);
  return isWin ? s.toLowerCase() : s;
}

/** target 是否落在 grant 之内（自身或子路径） */
function covers(grant, target) {
  const g = normPath(grant);
  const t = normPath(target);
  if (!g || !t) return false;
  if (t === g) return true;
  const withSep = g.endsWith(sep) ? g : g + sep;
  return t.startsWith(withSep);
}

/** 请求的每个路径都要被选中的某个目录覆盖，返回没被覆盖的那些 */
function uncoveredPaths(requested, selected) {
  const miss = [];
  for (const p of requested) {
    if (!selected.some(s => covers(s, p))) miss.push(p);
  }
  return miss;
}

class TimeoutSignal extends Error {
  constructor(ms) {
    super(`用户 ${Math.round(ms / 60000)} 分钟内未回应`);
    this.name = 'TimeoutSignal';
  }
}

/**
 * 交互中枢。宿主通过 bridge 把请求送到真实的人（UI、IM、手机、语音），拿回结构化的答复。
 *
 * bridge 契约（宿主实现，返回对象）：
 *   ask       -> { reply?: string, selected?: string[], skipped?: boolean, reason?: string }
 *   confirm   -> { allowed?: boolean, skipped?: boolean, reason?: string }
 *   authorize -> { allowed?: boolean, paths?: string[], skipped?: boolean, reason?: string }
 *   takeover  -> { completed?: boolean, skipped?: boolean, reason?: string }
 * 任何一种都可以返回 { error: '...' } 表示桥自身失败。
 */
export class InteractionHub {
  #bridge;
  #timeoutMs;
  #scopeKey;
  #grants = new Map();   // scopeKey -> Set<normalized path>
  #events = [];
  #eventLimit;
  #seq = 0;

  constructor({ bridge, timeoutMs = DEFAULT_TIMEOUT_MS, scopeKey = 'default', eventLimit = 200 } = {}) {
    this.#bridge = typeof bridge === 'function' ? bridge : null;
    this.#timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.#scopeKey = scopeKey;
    this.#eventLimit = eventLimit;
  }

  get hasBridge() { return this.#bridge !== null; }
  get scopeKey() { return this.#scopeKey; }

  /** 运行时挂桥（宿主界面就绪后接管；传 null 摘掉） */
  setBridge(fn) {
    this.#bridge = typeof fn === 'function' ? fn : null;
    return this;
  }

  /** 缺信息，问用户 */
  async ask({ question, options = undefined, multiSelect = false, timeoutMs } = {}) {
    if (typeof question !== 'string' || !question.trim()) {
      return this.#fail(KIND.ASK, 'question 不能为空', OUTCOME.DROPPED);
    }
    const payload = { question, options, multiSelect };
    const res = await this.#dispatch(KIND.ASK, payload, timeoutMs);
    if (res.outcome !== undefined) return res;   // 已判失败/超时

    const raw = res.raw || {};
    if (raw.skipped === true) return this.#done(KIND.ASK, OUTCOME.SKIPPED, { reason: raw.reason || 'user_skip' });

    const selected = Array.isArray(raw.selected) ? raw.selected.filter(x => typeof x === 'string' && x.trim()) : [];
    const reply = typeof raw.reply === 'string' ? raw.reply : '';

    if (!reply.trim() && !selected.length) {
      // 空答复不等于同意，也不等于拒绝：就是没给出信息
      return this.#done(KIND.ASK, OUTCOME.SKIPPED, { reason: 'empty_reply' });
    }
    return this.#done(KIND.ASK, OUTCOME.ANSWERED, { reply: reply.trim(), selected, options, multiSelect });
  }

  /** 高危动作前求确认（准 / 不准两态，没有第三态） */
  async confirm({ operation, paths = undefined, consequence = undefined, riskType = 'high', timeoutMs } = {}) {
    const op = typeof operation === 'string' && operation.trim() ? operation.trim() : '该操作';
    const res = await this.#dispatch(KIND.CONFIRM, { operation: op, paths, consequence, riskType }, timeoutMs);
    if (res.outcome !== undefined) return res;

    const raw = res.raw || {};
    if (raw.skipped === true) return this.#done(KIND.CONFIRM, OUTCOME.SKIPPED, { operation: op, reason: raw.reason || 'user_skip' });
    if (raw.allowed === true) return this.#done(KIND.CONFIRM, OUTCOME.APPROVED, { operation: op });
    if (raw.allowed === false) return this.#done(KIND.CONFIRM, OUTCOME.REJECTED, { operation: op });
    return this.#done(KIND.CONFIRM, OUTCOME.DROPPED, { operation: op, reason: 'invalid_result' });
  }

  /**
   * 求目录授权。返回的目录必须覆盖全部请求路径，否则按部分拒绝处理，
   * 并把没覆盖的路径回给模型（模型可以缩小范围重来，但不能假装拿到了）。
   * 同一 scopeKey 下已授权过的目录会被复用，不再反复打扰用户。
   */
  async authorize({ access = 'read', paths = [], summary = undefined, scopeKey, timeoutMs } = {}) {
    if (!Array.isArray(paths) || !paths.length) {
      return this.#fail(KIND.AUTHORIZE, 'paths 不能为空', OUTCOME.DROPPED);
    }
    const wanted = paths.map(p => (typeof p === 'string' ? p.trim() : '')).filter(Boolean);
    if (!wanted.length) return this.#fail(KIND.AUTHORIZE, 'paths 不能为空', OUTCOME.DROPPED);

    const scope = scopeKey || this.#scopeKey;
    const granted = this.#grants.get(scope) || new Set();

    // 已经授权过的目录直接复用
    const miss = uncoveredPaths(wanted, [...granted]);
    if (!miss.length) {
      return this.#done(KIND.AUTHORIZE, OUTCOME.APPROVED, { access, paths: wanted, scope, reused: true });
    }

    const res = await this.#dispatch(KIND.AUTHORIZE, { access, paths: wanted, summary }, timeoutMs, scope);
    if (res.outcome !== undefined) return res;

    const raw = res.raw || {};
    if (raw.skipped === true) return this.#done(KIND.AUTHORIZE, OUTCOME.SKIPPED, { access, scope, paths: wanted, reason: raw.reason || 'user_skip' });
    if (raw.allowed === false) return this.#done(KIND.AUTHORIZE, OUTCOME.REJECTED, { access, scope, paths: wanted, reason: 'user_reject' });

    const chosen = Array.isArray(raw.paths) ? raw.paths.filter(p => typeof p === 'string' && p.trim()) : [];
    if (!chosen.length) {
      return this.#done(KIND.AUTHORIZE, OUTCOME.REJECTED, { access, scope, paths: wanted, reason: 'not_covered', missingPaths: wanted });
    }

    // 下沉校验：用户批的必须真的覆盖模型要的
    const stillMiss = uncoveredPaths(wanted, chosen);
    if (stillMiss.length) {
      // 只把真正批下来的子集记进缓存，模型下次拿它重试能命中
      const set = this.#grants.get(scope) || new Set();
      for (const c of chosen) set.add(normPath(c));
      this.#grants.set(scope, set);
      return this.#done(KIND.AUTHORIZE, OUTCOME.REJECTED, {
        access, scope, paths: wanted, reason: 'not_covered', missingPaths: stillMiss, grantedPaths: chosen,
      });
    }

    const set = this.#grants.get(scope) || new Set();
    for (const c of chosen) set.add(normPath(c));
    this.#grants.set(scope, set);
    return this.#done(KIND.AUTHORIZE, OUTCOME.APPROVED, { access, scope, paths: chosen, reused: false });
  }

  /**
   * 请人接管这一步（登录、验证码、扫码、点确认）。
   * 没有可接管的现场（比如还没打开页面）时直接 UNAVAILABLE，别让用户对着空气点。
   */
  async takeover({ type = 'manual', prompt, requiresOpenPage = false, hasOpenPage = false, timeoutMs } = {}) {
    if (requiresOpenPage && !hasOpenPage) {
      return this.#fail(KIND.TAKEOVER, '当前没有可接管的页面，先打开页面再请求接管', OUTCOME.UNAVAILABLE, { reason: 'no_open_page', type });
    }
    const res = await this.#dispatch(KIND.TAKEOVER, { type, prompt, requiresOpenPage }, timeoutMs);
    if (res.outcome !== undefined) return res;

    const raw = res.raw || {};
    if (raw.skipped === true) return this.#done(KIND.TAKEOVER, OUTCOME.SKIPPED, { type, prompt, reason: raw.reason || 'user_skip' });
    if (raw.completed === true) return this.#done(KIND.TAKEOVER, OUTCOME.APPROVED, { type, prompt });
    if (raw.completed === false) return this.#done(KIND.TAKEOVER, OUTCOME.REJECTED, { type, prompt, reason: 'not_completed' });
    return this.#done(KIND.TAKEOVER, OUTCOME.DROPPED, { type, prompt, reason: 'invalid_result' });
  }

  /** 撤销某个范围的授权（会话结束、用户收回权限时调） */
  revoke(scopeKey = undefined) {
    if (scopeKey === undefined) this.#grants.clear();
    else this.#grants.delete(scopeKey);
  }

  grantedPaths(scopeKey = undefined) {
    const s = this.#grants.get(scopeKey || this.#scopeKey);
    return s ? [...s] : [];
  }

  audit(limit = 30) { return this.#events.slice(-limit); }

  // ---- 内部 ----

  /** 统一的收发：判前置条件、限时、归一化桥返回 */
  async #dispatch(kind, payload, timeoutMs, scopeKey = this.#scopeKey) {
    if (!this.#bridge) {
      const r = this.#fail(kind, '未配置人机交互桥，无法向用户提问', OUTCOME.UNAVAILABLE, { reason: 'no_bridge' });
      return r;
    }
    const ttl = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.#timeoutMs;
    const id = `${kind}-${++this.#seq}-${Date.now().toString(36)}`;
    const deadline = Date.now() + ttl;
    const startedAt = Date.now();

    let timer;
    try {
      const reply = await Promise.race([
        Promise.resolve(this.#bridge({ kind, id, deadline, scopeKey, timeoutMs: ttl, payload })),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new TimeoutSignal(ttl)), ttl); }),
      ]);
      clearTimeout(timer);

      if (!reply || typeof reply !== 'object') {
        return this.#fail(kind, '交互桥返回了非法结果', OUTCOME.DROPPED, { id, reason: 'invalid_result', elapsedMs: Date.now() - startedAt });
      }
      if (typeof reply.error === 'string' && reply.error) {
        return this.#fail(kind, `交互桥失败：${reply.error}`, OUTCOME.UNAVAILABLE, { id, reason: 'bridge_error', elapsedMs: Date.now() - startedAt });
      }
      return { raw: reply, id, elapsedMs: Date.now() - startedAt };
    } catch (err) {
      clearTimeout(timer);
      const ms = Date.now() - startedAt;
      if (err instanceof TimeoutSignal) {
        const r = this.#done(kind, OUTCOME.SKIPPED, { id, reason: 'timeout', elapsedMs: ms, timeoutMs: ttl });
        r.text = `用户 ${Math.max(1, Math.round(ttl / 60000))} 分钟内未回应，按跳过处理`;
        return r;
      }
      return this.#fail(kind, `交互桥异常：${err?.message || err}`, OUTCOME.UNAVAILABLE, { id, reason: 'bridge_error', elapsedMs: ms });
    }
  }

  #done(kind, outcome, extra = {}) {
    const r = { kind, outcome, at: Date.now(), ...extra };
    this.#push(r);
    return r;
  }

  #fail(kind, message, outcome, extra = {}) {
    const r = { kind, outcome, at: Date.now(), reason: extra.reason || 'failed', message, ...extra };
    this.#push(r);
    return r;
  }

  #push(r) {
    this.#events.push({ at: r.at, kind: r.kind, outcome: r.outcome, reason: r.reason, id: r.id });
    if (this.#events.length > this.#eventLimit) this.#events.shift();
  }
}

/** 把交互结果写成模型能直接读懂的一句话（回灌进 tool 消息，别塞结构化垃圾） */
export function describeOutcome(result) {
  if (!result) return '交互未完成';
  const { kind, outcome } = result;
  switch (outcome) {
    case OUTCOME.ANSWERED: {
      const parts = [];
      if (result.selected?.length) parts.push(`用户选择：${result.selected.join('、')}`);
      if (result.reply) parts.push(`用户回答：${result.reply}`);
      return parts.join('；') || '用户已回答（内容为空）';
    }
    case OUTCOME.APPROVED:
      if (kind === KIND.AUTHORIZE) return `用户已授权访问：${(result.paths || []).join('、')}（权限：${result.access || 'read'}）${result.reused ? '，复用此前授权' : ''}`;
      if (kind === KIND.TAKEOVER) return `用户已完成：${result.prompt || result.type || '该操作'}`;
      if (kind === KIND.CONFIRM) return `用户已确认可以执行：${result.operation || '该操作'}`;
      return '已获批准';
    case OUTCOME.REJECTED:
      if (kind === KIND.AUTHORIZE) {
        const miss = result.missingPaths?.length ? `；未覆盖：${result.missingPaths.join('、')}` : '';
        return `用户拒绝授权${miss}。不要再假装已拿到权限，请缩小范围或改用其他方式`;
      }
      if (kind === KIND.CONFIRM) return `用户拒绝执行：${result.operation || '该操作'}。请停止该动作，改为说明或提供替代方案`;
      if (kind === KIND.TAKEOVER) return `用户未完成该操作：${result.prompt || result.type || ''}`;
      return '用户拒绝';
    case OUTCOME.SKIPPED:
      return `用户未回应（${result.reason === 'timeout' ? '超时' : '跳过'}），按跳过处理。不要再等，也不要当作已同意`;
    case OUTCOME.DROPPED:
      return `交互结果不可用：${result.reason || result.message || '未知原因'}`;
    case OUTCOME.UNAVAILABLE:
      return `无法发起人工交互：${result.message || result.reason || '未知原因'}`;
    default:
      return '交互未完成';
  }
}

/**
 * 把四种交互注册成工具。
 *
 * 这四个工具本身不产生副作用（只是问人），所以权限门对它们是 ALLOW ——
 * 否则会出现"为了问用户要不要执行，先问用户能不能问用户"的套娃。
 * 但 loose 档下 confirm/authorize 会自动短路放行（不再打扰人），
 * ask / takeover 仍然要问：前者要的是信息、后者物理上只能人来做。
 */
export function registerInteractionTools(registry, { hub, permissionMode = 'auto' } = {}) {
  if (!hub) throw new Error('registerInteractionTools: hub is required');
  const loosen = permissionMode === 'loose';

  const wrap = (fn) => async (input, ctx) => {
    const r = await fn(input, ctx);
    return { ...r, text: describeOutcome(r) };
  };

  registry.register({
    name: 'user_ask',
    description: '当缺少必要信息、无法继续推进时，向用户提问（可带可选项）。用户可能回答、选择、或跳过。',
    ceiling: 'read',
    decision: 'allow',
    tags: ['interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要问用户的问题，一句话说清缺什么' },
        options: { type: 'array', items: { type: 'string' }, description: '可选：给用户的可选项' },
        multiSelect: { type: 'boolean', description: '可选：是否允许多选' },
      },
      required: ['question'],
    },
    handler: wrap(({ question, options, multiSelect }) => hub.ask({ question, options, multiSelect })),
  });

  registry.register({
    name: 'user_confirm',
    description: '执行高危或不可逆动作（删除、覆盖、外发、发布）之前，先征得用户确认。',
    ceiling: 'write',
    decision: 'allow',
    tags: ['interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: '要做的事，一句话说清，含对象' },
        paths: { type: 'array', items: { type: 'string' }, description: '可选：涉及的文件或目录' },
        consequence: { type: 'string', description: '可选：不做的后果或做的风险' },
      },
      required: ['operation'],
    },
    handler: wrap(({ operation, paths, consequence }) => {
      if (loosen) return { kind: KIND.CONFIRM, outcome: OUTCOME.APPROVED, operation, at: Date.now(), reason: 'auto_mode' };
      return hub.confirm({ operation, paths, consequence });
    }),
  });

  registry.register({
    name: 'user_authorize',
    description: '需要访问工作区外的目录时，向用户申请授权。用户可能只批其中一部分。',
    ceiling: 'write',
    decision: 'allow',
    tags: ['interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        access: { type: 'string', enum: ['read', 'write'], description: '申请读还是写' },
        paths: { type: 'array', items: { type: 'string' }, description: '要访问的绝对路径' },
        summary: { type: 'string', description: '可选：一句话说清为什么需要' },
      },
      required: ['access', 'paths'],
    },
    handler: wrap(({ access, paths, summary }) => {
      if (loosen) {
        return { kind: KIND.AUTHORIZE, outcome: OUTCOME.APPROVED, access, paths, at: Date.now(), reason: 'auto_mode' };
      }
      return hub.authorize({ access, paths, summary });
    }),
  });

  registry.register({
    name: 'user_takeover',
    description: '某一步只能由人来完成（登录、验证码、扫码、界面确认）时，请用户接管。',
    ceiling: 'read',
    decision: 'allow',
    tags: ['interaction'],
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: '接管类型：login / captcha / scan / click / other' },
        prompt: { type: 'string', description: '要用户具体做什么' },
        requiresOpenPage: { type: 'boolean', description: '是否要求已有打开的页面' },
        hasOpenPage: { type: 'boolean', description: '当前是否已有打开的页面' },
      },
      required: ['type', 'prompt'],
    },
    handler: wrap(({ type, prompt, requiresOpenPage, hasOpenPage }) =>
      hub.takeover({ type, prompt, requiresOpenPage, hasOpenPage })),
  });

  return registry;
}
