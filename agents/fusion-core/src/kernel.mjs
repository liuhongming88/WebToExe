// FusionKernel —— 总控内核本体
// 把通行做法里的运行时机理合成一条可执行的回合循环，并对外暴露一套服务面。
//
// 回合骨架（服务与事件同构的那条链）：
//   session.start
//    └─ turn.start
//        ├─ prompt.compose          分节组装系统提示
//        ├─ model.complete          调模型（含 tools 定义）
//        ├─ model.classify          意图/技能路由（可选）
//        ├─ tool.check → tool.call  权限门 → 执行（强制走门）
//        ├─ turn.step               结果回灌，进入下一 step
//        └─ turn.complete / turn.abort
//    └─ session.compact            上下文压缩
//
// 各家实现的冲突点都收敛到这条链上处理，见下方每个环节的注释。

import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventBus } from './bus.mjs';
import { PromptComposer, DEFAULT_IDENTITY, DEFAULT_TOOLS_NOTE } from './prompt.mjs';
import { ToolRegistry, DECISION, registerBuiltinTools } from './tools.mjs';
import { createModel } from './model.mjs';
import { StateStore, SessionMemory, createStore } from './memory.mjs';
import { LongTermMemory } from './longterm.mjs';
import { SkillRouter, BINDING } from './skills.mjs';
import { AgentRegistry, BUILTIN_AGENT_TYPES } from './agents.mjs';
import { actionOfTool, resourceOfInput } from './agent_permissions.mjs';
import { InteractionHub, registerInteractionTools } from './interaction.mjs';

let sessionSeq = 0;
const __dir = dirname(fileURLToPath(import.meta.url));

/** 规则装载顺序：核心行为纪律在前，小模型预算不够时先被裁掉的是次要纪律 */
const RULE_ORDER = ['agent-loop', 'tool-use', 'result-presentation', 'task-management', 'interaction-modes', 'memory-system', 'a2a-delegation', 'engineering-feedback'];

/** 读取内核自带的规则目录，按重要性排序（缺失即视为无规则，不影响启动） */
async function loadBuiltinRules(dir) {
  try {
    const files = (await readdir(dir)).filter(f => f.endsWith('.md'));
    const base = new Map(files.map(f => [f.replace(/\.md$/, ''), f]));
    const ordered = RULE_ORDER.map(b => base.get(b)).filter(Boolean);
    const rest = files
      .filter(f => !RULE_ORDER.includes(f.replace(/\.md$/, '')))
      .sort();
    const parts = [];
    for (const f of [...ordered, ...rest]) {
      const text = (await readFile(join(dir, f), 'utf8')).trim();
      if (text) parts.push(text);
    }
    return parts;
  } catch { return []; }
}

export class FusionKernel {
  constructor(opts = {}) {
    this.bus = new EventBus({ logLimit: opts.logLimit ?? 800 });
    this.model = opts.model || createModel(opts.modelConfig || { backend: 'mock' });
    this.tools = opts.tools || new ToolRegistry({ onAsk: opts.onAsk, cacheTtlMs: opts.cacheTtlMs ?? 10000 });
    this.state = opts.state || new StateStore();
    this.store = opts.store || (opts.dataDir ? createStore(opts.dataDir) : null);
    this.dataDir = opts.dataDir || null;
    this.auditDir = opts.auditDir || (this.dataDir ? (this.dataDir + '/audit') : null);
    this.longTerm = opts.longTermMemory || (opts.dataDir ? new LongTermMemory(join(opts.dataDir, 'longterm.json')) : null);
    this.cacheTtlMs = opts.cacheTtlMs ?? 10000;
    this.composer = opts.composer || new PromptComposer({ identity: opts.identity });
    this.skills = opts.skills || null;
    this.agents = opts.agents || new AgentRegistry({ maxDepth: opts.maxSubDepth ?? 2 });
    this.identity = opts.identity || DEFAULT_IDENTITY;
    this.maxSteps = opts.maxSteps ?? 12;
    this.workspace = opts.workspace || opts.fsRoot || process.cwd();
    this.readOnly = !!opts.readOnly;
    this.planMode = !!opts.planMode;
    this.maxToolOutput = opts.maxToolOutput ?? 20000;
    // 读取项目根的 AGENTS.md / CLAUDE.md 注入上下文（镜像 Codebuff）
    this.agentDocs = '';
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'agents.md', 'claude.md']) {
      const p = pathJoin(this.workspace, name);
      if (existsSync(p)) {
        try { this.agentDocs += `\n### ${name}\n${readFileSync(p, 'utf8').slice(0, 4000)}`; } catch { /* ignore */ }
      }
    }
    this.maxRulesChars = opts.maxRulesChars ?? 2400;
    this.loadRules = opts.loadRules !== false;
    this.rulesDir = opts.rulesDir || join(__dir, '..', 'rules');
    this.rulesParts = [];
    this.sessions = new Map();
    this.hooks = { preToolUse: [], postToolUse: [], sessionStart: [], sessionEnd: [] };

    // 子代理 spawner：进程内子会话，共享工具表但独立上下文
    this.agents.setSpawner((spec, task) => this.#runSubAgent(spec, task));

    for (const t of (opts.agentTypes || BUILTIN_AGENT_TYPES)) this.agents.register(t);

    // 人机交互层：问人 / 求确认 / 求授权 / 请人接管。四个原语各自有不同结果语义，
    // 不能压成一个布尔——压扁之后"用户拒绝"和"用户没回"就分不开了。
    const permissionMode = opts.permissionMode || 'auto';
    this.interaction = opts.interaction || new InteractionHub({
      bridge: opts.onInteract,
      timeoutMs: opts.interactTimeoutMs,
      scopeKey: opts.scopeKey,
    });

    if (opts.builtinTools !== false) {
      registerBuiltinTools(this.tools, {
        fsRoot: opts.fsRoot || this.workspace,
        workspace: opts.workspace || this.workspace,
        permissionMode,
        readOnly: this.readOnly,
        planMode: this.planMode,
        store: this.store,
        longTerm: this.longTerm,
        onAsk: opts.onAsk,
        maxToolOutput: this.maxToolOutput,
        cacheTtlMs: this.cacheTtlMs,
      });
    }
    if (opts.interactionTools !== false) {
      registerInteractionTools(this.tools, { hub: this.interaction, permissionMode });
    }
  }

  /** 异步初始化：加载技能索引 + 内置规则 */
  async init() {
    if (this.skills && this.skills instanceof SkillRouter && this.skills.count === 0) {
      await this.skills.load();
    }
    if (this.loadRules) this.rulesParts = await loadBuiltinRules(this.rulesDir);
    return this;
  }

  /** 装载的规则全文（供诊断/测试；预算裁剪在组装时做） */
  get rulesText() { return this.rulesParts.join('\n\n'); }

  static async create(opts) { return new FusionKernel(opts).init(); }

  // -------------------------------------------------------------------------
  // 会话
  // -------------------------------------------------------------------------
  /**
   * 新建会话。一个会话 = 一个接入方的对话上下文。
   * @param {object} opts
   * @param {object} opts.meta        平台侧标识（平台名、用户、项目等）
   * @param {string} opts.identity    覆盖默认身份（不同平台可有不同人格）
   * @param {string[]} opts.skills    预挂技能 id
   * @param {string[]} opts.tools     限定可用工具；null/省略=全部
   */
  async createSession({ meta = {}, identity, skills = [], tools = null, permissions = null, agentName = null } = {}) {
    const id = `s_${Date.now().toString(36)}_${++sessionSeq}`;
    const session = {
      id,
      meta,
      identity: identity || this.identity,
      pinnedSkills: skills,
      allowedTools: tools,
      // agent 级资源权限（由子代理类型带入，只能收紧工具层）
      agentName: agentName || null,
      agentPermissions: Array.isArray(permissions) ? permissions : null,
      lastSkillIds: [],
      abort: null,
      memory: new SessionMemory({ meta }),
    };
    session.allowsTool = (name) => !session.allowedTools || session.allowedTools.includes(name);
    this.sessions.set(id, session);
    await this.bus.emit('session.start', { sessionId: id, meta });
    return session;
  }

  async endSession(session) {
    await this.compact(session).catch(() => {});
    this.sessions.delete(session.id);
    await this.bus.emit('session.end', { sessionId: session.id, usage: session.memory.usage });
    return { sessionId: session.id, usage: session.memory.usage };
  }

  /** 读取某回合的审计记录（回放/观测用） */
  async readAudit(turnId) {
    if (!this.auditDir) return null;
    try {
      return JSON.parse(await readFile(this.auditDir + '/' + turnId + '.json', 'utf8'));
    } catch { return null; }
  }

  /** 落盘审计记录（失败不影响主流程） */
  async #writeAudit(turnId, data) {
    if (!this.auditDir) return;
    try {
      await mkdir(this.auditDir, { recursive: true });
      await writeFile(this.auditDir + '/' + turnId + '.json', JSON.stringify(data, null, 2), 'utf8');
    } catch { /* 审计失败不影响主流程 */ }
  }

  async compact(session, opts = {}) {
    const summarizer = this.model.name === 'mock' ? null : async (headText) => {
      const r = await this.model.complete({
        messages: [
          { role: 'system', content: '把以下对话压缩成要点摘要，保留已确认的口径、结论、未完成项、文件路径。不要客套。' },
          { role: 'user', content: headText },
        ],
        temperature: 0,
      });
      return r.text || headText.slice(0, 500);
    };
    // 必须走 setter：记忆层的摘要器是私有字段，往会话对象上挂属性读不到
    session.memory.setSummarizer(summarizer);
    const r = await session.memory.compact(opts);
    await this.bus.emit('session.compact', { sessionId: session.id, ...r });
    return r;
  }

  // -------------------------------------------------------------------------
  // 回合（核心循环）
  // -------------------------------------------------------------------------
  /**
   * 跑一个回合：一条用户输入进，一条最终答复出。
   * 同一会话串行化：并发调用会排队，避免记忆被两条消息交错写坏
   * （实测踩过：同 session 两条消息并发，第二轮回数读到了半截结果，答出错误数字）。
   * @returns {Promise<{ok:boolean, text:string, steps:number, usage:object, stopReason:string, toolCalls:number, events:object[], error?:string}>}
   */
  /** 计划模式升级：先产出计划（只读/不执行），存入 session.lastPlan */
  async plan(session, userText, opts = {}) {
    const r = await this.runTurn(session, userText, { ...opts, planFirst: true });
    if (r && r.ok) session.lastPlan = r.text;
    session.planApproved = false;
    return r;
  }

  /** 批准当前计划 */
  approvePlan(session) { session.planApproved = true; return { ok: true, plan: session.lastPlan || null }; }

  /** 按已批准的计划执行（注入计划到上下文） */
  async executePlan(session, userText, opts = {}) {
    if (!session.planApproved) return { ok: false, error: 'plan not approved' };
    const plan = session.lastPlan || '';
    const prompt = plan ? `已批准的计划：
${plan}

请按计划执行：
${userText || ''}` : (userText || '');
    return await this.runTurn(session, prompt, { ...opts, planFirst: false });
  }

  async runTurn(session, userText, opts = {}) {
    const prev = session._queueTail || Promise.resolve();
    let release;
    session._queueTail = new Promise((r) => { release = r; });
    await prev.catch(() => {});
    try {
      return await this.#runTurnInner(session, userText, opts);
    } finally {
      release();
    }
  }

  async #runTurnInner(session, userText, { maxSteps = this.maxSteps, onEvent = null, planFirst = false } = {}) {
    const turnId = `t_${Date.now().toString(36)}_${++sessionSeq}`;
    const ac = new AbortController();
    session.abort = ac;
    // 时间戳在回合开始时取一次并固定：每步都刷新会让系统提示前缀变化，服务端前缀缓存全废
    session._turnStartedIso = new Date().toISOString();
    const events = [];
    const emit = async (event, payload) => {
      const rec = { event, payload };
      events.push(rec);
      if (typeof onEvent === 'function') { try { onEvent(rec); } catch { /* 订阅方异常不影响主流程 */ } }
      await this.bus.emit(event, payload, { sessionId: session.id, turnId });
    };

    const usage = { input: 0, output: 0 };
    let steps = 0;
    let toolCallCount = 0;
    let finalText = '';
    let stopReason = 'stop';

    await emit('turn.start', { turnId, sessionId: session.id, input: userText });
    session.memory.addUser(userText);

    // ---- 技能路由（无模型也能命中的关键词路由；有模型时可用于精排，这里不强制）----
    let skillIds = [...session.pinnedSkills];
    if (this.skills?.count) {
      const cands = this.skills.match(userText, { limit: 3 });
      for (const c of cands) {
        if (c.score >= 3 && !skillIds.includes(c.id)) skillIds.push(c.id);
      }
    }
    session.lastSkillIds = skillIds;

    try {
      while (steps < maxSteps) {
        if (ac.signal.aborted) { stopReason = 'aborted'; break; }
        steps += 1;

        // ---- 1. 组装系统提示（分节，带预算）----
        const skillSection = this.skills && skillIds.length
          ? await this.skills.buildSkillSection(skillIds, { maxChars: 5200 })
          : '';
        const composed = await this.composer.compose({
          identity: session.identity,
          rules: this.#rulesSection(planFirst && steps === 1),
          skills: skillSection || undefined,
          task: userText,
          memory: await this.#memorySection(session),
          context: this.#contextSection(session),
          toolsNote: DEFAULT_TOOLS_NOTE,
        });
        await emit('prompt.compose', {
          step: steps, sections: composed.sections.map(s => s.id),
          totalChars: composed.totalChars, dropped: composed.dropped,
        });

        // ---- 2. 调模型（带工具定义）----
        const modelTools = this.tools.toModelTools({ filter: t => session.allowsTool(t.name) });
        const messages = [{ role: 'system', content: composed.system }, ...session.memory.transcript()];

        let res;
        try {
          res = await this.model.complete({ messages, tools: modelTools });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await emit('turn.error', { step: steps, error: msg });
          return { ok: false, error: msg, text: finalText, steps, usage, stopReason: 'error', toolCalls: toolCallCount, events };
        }

        usage.input += res.usage?.input || 0;
        usage.output += res.usage?.output || 0;
        session.memory.account(res.usage);
        await emit('model.complete', { step: steps, stopReason: res.stopReason, outputChars: (res.text || '').length });

        // ---- 3. 无工具调用 = 本回合结束 ----
        if (!res.toolCalls?.length) {
          finalText = res.text || '';
          session.memory.addAssistant(finalText);
          stopReason = res.stopReason || 'stop';
          break;
        }

        // ---- 4. 有工具调用：记 assistant(tool_calls)，逐个过权限门再执行 ----
        toolCallCount += res.toolCalls.length;
        session.memory.add({
          role: 'assistant',
          content: res.text || '',
          tool_calls: res.toolCalls.map(tc => ({
            id: tc.id, type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.input || {}) },
          })),
        });

        const ctx = { sessionId: session.id, turnId, step: steps };
        for (const tc of res.toolCalls) {
          // 中止后仍要给每个未执行的调用补一条 tool 响应：
          // 少了它，下一轮 messages 里就是"有 tool_calls 却没有对应 tool 回复"，
          // OpenAI 协议直接 400，该会话从此坏死。
          if (ac.signal.aborted) {
            session.memory.addTool(tc.name, { error: '回合已中止，未执行' }, { callId: tc.id });
            continue;
          }

          // 工具前置钩子（外部钩子体系可按同名事件挂载）
          await emit('hook.tool.pre', { name: tc.name, input: tc.input });
          await this.#runHooks('preToolUse', { name: tc.name, input: tc.input, ctx });

          const verdict = this.tools.check(tc.name, tc.input, ctx);
          await emit('tool.check', { name: tc.name, decision: verdict.decision, reason: verdict.reason });

          // agent 级资源权限：只收紧、不放宽。工具层已经拒的不可能在这里复活；
          // 这里判 deny/ask 就直接截停（agent 层没有人工桥，ask 一律按不放行处理）。
          if (session.agentPermissions && session.agentName) {
            const gate = this.agents.check(session.agentName, actionOfTool(tc.name), resourceOfInput(tc.input));
            if (gate.decision !== 'allow') {
              const why = `agent 级权限拦截：${session.agentName} ${gate.rule}`;
              await emit('tool.check', { name: tc.name, decision: 'deny', reason: why });
              session.memory.addTool(tc.name, { error: why }, { callId: tc.id });
              continue;
            }
          }

          const r = await this.tools.call(tc.name, tc.input, ctx);
          await emit('tool.call', { name: tc.name, ok: r.ok, error: r.error, decision: r.decision });
          await emit('hook.tool.post', { name: tc.name, ok: r.ok });
          await this.#runHooks('postToolUse', { name: tc.name, ok: r.ok, result: r.value, ctx });

          if (!r.ok) {
            if (!Array.isArray(session._failureLog)) session._failureLog = [];
            session._failureLog.push({ name: tc.name, error: r.error, step: steps, at: Date.now() });
            if (session._failureLog.length > 20) session._failureLog.shift();
            // 失败记忆持久化：把失败记录到长期记忆，供后续会话召回
            if (this.longTerm) {
              this.longTerm.remember(`工具失败：${tc.name} → ${String(r.error || '').slice(0, 160)}`, { ns: 'failures' }).catch(() => {});
            }
          }
          session.memory.addTool(tc.name, r.ok ? r.value : { error: r.error }, { callId: tc.id });
        }

        await emit('turn.step', { step: steps, aborted: ac.signal.aborted });
      }

      if (steps >= maxSteps && !finalText) {
        stopReason = 'max_steps';
        finalText = finalText || '（已达本轮工具调用上限，先汇报已完成部分）';
        session.memory.addAssistant(finalText);
      }
    } finally {
      session.abort = null;
    }

    const modelUsage = typeof this.model.usage === 'function' ? this.model.usage() : null;
    await emit('turn.complete', { turnId, stopReason, steps, toolCalls: toolCallCount, usage, modelUsage, modelCost: (typeof this.model.cost === 'function' ? this.model.cost() : 0) });
    // 可观测性：把本回合事件落盘，支持回放/审计
    await this.#writeAudit(turnId, { sessionId: session.id, turnId, userText, stopReason, steps, toolCalls: toolCallCount, usage, modelUsage, events });
    return { ok: true, text: finalText, steps, usage, stopReason, toolCalls: toolCallCount, events, modelUsage, modelCost: (typeof this.model.cost === 'function' ? this.model.cost() : 0) };
  }

  /** 中止当前回合 */
  abortTurn(session) {
    if (session.abort) { session.abort.abort(); return { aborted: true }; }
    return { aborted: false, reason: 'no active turn' };
  }

  addHook(type, fn) {
    if (!this.hooks[type]) throw new Error(`unknown hook type: ${type}`);
    this.hooks[type].push(fn);
    return () => { this.hooks[type] = this.hooks[type].filter(f => f !== fn); };
  }

  async #runHooks(type, payload) {
    for (const fn of this.hooks[type] || []) {
      try { await fn(payload); } catch { /* 钩子异常不阻断回合 */ }
    }
  }

  // -------------------------------------------------------------------------
  // 子代理
  // -------------------------------------------------------------------------
  async #runSubAgent(spec, task) {
    // 深度护栏在 AgentRegistry.spawn 里（唯一入口），这里只负责把子会话跑起来
    const sub = await this.createSession({
      meta: { subagent: spec.name, parent: spec.parentId },
      identity: spec.identity,
      skills: spec.skills || [],
      tools: spec.tools || null,
      permissions: spec.permissions || null,
      agentName: spec.name,
    });
    try {
      const r = await this.runTurn(sub, task, { maxSteps: Math.max(3, Math.floor(this.maxSteps / 2)) });
      return { text: r.text, ok: r.ok, usage: r.usage, steps: r.steps };
    } finally {
      this.sessions.delete(sub.id);
    }
  }

  // -------------------------------------------------------------------------
  // 分节内容
  // -------------------------------------------------------------------------
  /** 行为规则节：按整份规则累积到预算，不切半条；再接本轮临时附加要求 */
  #rulesSection(extra) {
    const parts = [];
    let used = 0;
    for (const p of this.rulesParts) {
      if (used + p.length > this.maxRulesChars) break;
      parts.push(p);
      used += p.length;
    }
    if (extra) parts.push('本轮先输出简短计划（3-6 步），不要直接动手；计划之后按步骤执行。');
    return parts.length ? parts.join('\n\n') : undefined;
  }

  async #memorySection(session) {
    const lines = [];
    const facts = this.state.get('facts', { ns: `session:${session.id}`, fallback: null });
    if (facts) lines.push(typeof facts === 'string' ? facts : Object.entries(facts).map(([k, v]) => `- ${k}: ${v}`).join('\n'));
    // 跨会话长期记忆：把落盘的事实/结论注入系统提示，避免重复交代
    if (this.longTerm) {
      try {
        const ltf = await this.longTerm.facts();
        const entries = [];
        for (const ns of Object.keys(ltf)) {
          for (const k of Object.keys(ltf[ns] || {})) entries.push(`- [${ns}] ${k}: ${ltf[ns][k]}`);
        }
        if (entries.length) lines.push(`长期记忆（事实）：\n${entries.join('\n')}`);
        const concs = await this.longTerm.conclusions({ limit: 5 });
        if (concs.length) lines.push(`过往结论：\n${concs.map(c => `- ${c.text}`).join('\n')}`);
      } catch { /* 记忆读取失败不阻断回合 */ }
    }
    // 失败记忆：把近期失败落盘的错误提示给模型，避免原地重复
    const fl = session._failureLog || [];
    if (fl.length) {
      const recent = fl.slice(-3).map(f => `- ${f.name}: ${String(f.error || '').slice(0, 120)}`);
      lines.push(`近期失败（避免重复）：\n${recent.join('\n')}`);
    }
    return lines.filter(Boolean).join('\n\n');
  }

  #contextSection(session) {
    const lines = [`- 会话: ${session.id}`];
    if (session.meta?.platform) lines.push(`- 接入平台: ${session.meta.platform}`);
    if (session.meta?.cwd) lines.push(`- 工作区: ${session.meta.cwd}`);
    if (session.meta?.surface) lines.push(`- 交互面: ${session.meta.surface}`);
    lines.push(`- 时间: ${session._turnStartedIso || new Date().toISOString()}`);
    if (this.readOnly || this.planMode) lines.push(`- 模式: ${this.readOnly ? '只读' : ''}${this.planMode ? '计划' : ''}`.trim());
    let out = lines.join('\n');
    if (this.agentDocs) out += `\n\n## 项目约定（AGENTS.md/CLAUDE.md）\n${this.agentDocs}`;
    return out;
  }

  /** 设置本会话的长期事实（会被组装进记忆节） */
  setFacts(session, facts) {
    return this.state.set('facts', facts, { ns: `session:${session.id}` });
  }

  // -------------------------------------------------------------------------
  // 对外 API 面（给任意平台调用，命名与契约 21 服务同构）
  // -------------------------------------------------------------------------
  services() {
    const k = this;
    return {
      'session.start': (opts) => k.createSession(opts),
      'session.end': (s) => k.endSession(s),
      'session.compact': (s, o) => k.compact(s, o),
      'session.usage': (s) => s.memory.usage,
      'turn.run': (s, text, o) => k.runTurn(s, text, o),
      'turn.abort': (s) => k.abortTurn(s),
      'prompt.compose': (facts) => k.composer.compose(facts),
      'model.complete': (req) => k.model.complete(req),
      'model.classify': (t, l) => k.model.classify(t, l),
      'model.fork': (req) => k.model.fork(req),
      'tool.list': (o) => k.tools.list(o),
      'tool.check': (n, i, c) => k.tools.check(n, i, c),
      'tool.call': (n, i, c) => k.tools.call(n, i, c),
      'tool.register': (spec) => k.tools.register(spec),
      'tool.unregister': (n) => k.tools.unregister(n),
      'agent.register': (spec) => k.agents.register(spec),
      'agent.spawn': (n, t) => k.agents.spawn(n, t),
      'agent.spawnMany': (items, o) => k.agents.spawnMany(items, o),
      'agent.list': () => k.agents.list(),
      'session.facts': (s, facts) => k.setFacts(s, facts),
      'skill.match': (q, o) => (k.skills ? k.skills.match(q, o) : []),
      'skill.read': (id, o) => (k.skills ? k.skills.readBody(id, o) : null),
      'state.get': (key, o) => k.state.get(key, o),
      'state.set': (key, val, o) => k.state.set(key, val, o),
      'memory.longterm.get': async (key, o) => (k.longTerm ? k.longTerm.get(key, o) : undefined),
      'memory.longterm.set': async (key, val, o) => (k.longTerm ? k.longTerm.set(key, val, o) : val),
      'memory.longterm.delete': async (key, o) => (k.longTerm ? k.longTerm.delete(key, o) : false),
      'memory.longterm.list': async (o) => (k.longTerm ? k.longTerm.list(o) : {}),
      'memory.longterm.remember': async (text, o) => (k.longTerm ? k.longTerm.remember(text, o) : 0),
      'memory.longterm.conclusions': async (o) => (k.longTerm ? k.longTerm.conclusions(o) : []),
      'store.get': async (key, fb) => (k.store ? k.store.get(key, fb) : fb),
      'store.set': async (key, val) => (k.store ? k.store.set(key, val) : val),
      'hook.add': (type, fn) => k.addHook(type, fn),
      'trace': (n) => k.bus.log(n),

      // 人机交互：四个原语 + 授权回收
      'user.ask': (o) => k.interaction.ask(o),
      'user.confirm': (o) => k.interaction.confirm(o),
      'user.authorize': (o) => k.interaction.authorize(o),
      'user.takeover': (o) => k.interaction.takeover(o),
      'user.granted': (scope) => k.interaction.grantedPaths(scope),
      'user.revoke': (scope) => k.interaction.revoke(scope),
      'user.audit': (n) => k.interaction.audit(n),
    };
  }
}

export { EventBus, PromptComposer, ToolRegistry, DECISION, createModel, StateStore, SessionMemory, SkillRouter, BINDING, AgentRegistry, DEFAULT_IDENTITY, LongTermMemory };
export default FusionKernel;
