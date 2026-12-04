// 模型适配层：三个函数 complete / fork / classify
// 后端可换，上层契约不变：
//   model.complete(req)  -> { text, toolCalls, usage, stopReason }
//   model.fork(req)      -> { text, usage }         走会话前缀（服务端 caching 友好）
//   model.classify(text, labels) -> label | undefined
// 内置 mock 后端：没接模型也能跑通整条回合，用于自测与离线演示。

const OPENAI_DEFAULT = 'https://api.openai.com/v1';
const OLLAMA_DEFAULT = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

/** 各后端自己的默认端点（别把 ollama 请求打到 openai 去，实测踩过 "fetch failed"） */
const DEFAULT_BASE = {
  mock: OPENAI_DEFAULT,
  openai: OPENAI_DEFAULT,
  ollama: OLLAMA_DEFAULT,
};

/** 规范化端点：允许只写 host:port（Ollama 的 OLLAMA_HOST 就是这种形态，不带协议） */
function normalizeBase(raw, fallback) {
  let s = String(raw || fallback).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s;
}

/** 把统一请求转成 OpenAI chat/completions 载荷 */
function toOpenAIPayload(req, { model, temperature = 0.2, maxTokens }) {
  const body = {
    model: req.model || model,
    messages: req.messages,
    temperature: req.temperature ?? temperature,
  };
  if (req.tools?.length) {
    body.tools = req.tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } },
    }));
    body.tool_choice = req.toolChoice || 'auto';
  }
  if (req.maxTokens || maxTokens) body.max_tokens = req.maxTokens || maxTokens;
  return body;
}

/** 把 OpenAI 响应归一成统一结构 */
function fromOpenAI(json) {
  const choice = json?.choices?.[0] || {};
  const msg = choice.message || {};
  const toolCalls = (msg.tool_calls || []).map(tc => ({
    id: tc.id,
    name: tc.function?.name,
    input: safeJson(tc.function?.arguments),
  }));
  return {
    text: msg.content ?? '',
    toolCalls,
    usage: {
      input: json?.usage?.prompt_tokens ?? 0,
      output: json?.usage?.completion_tokens ?? 0,
    },
    stopReason: choice.finish_reason || 'stop',
    raw: json,
  };
}

/**
 * 把统一 messages 适配成 Ollama /api/chat 的形态。
 * 差异点（实测踩到的）：
 *   1. Ollama 的 tool_calls.function.arguments 必须是 **对象**，传 JSON 字符串会 400
 *      （"Value looks like object, but can't find closing '}' symbol"）
 *   2. Ollama 不识别 tool_call_id / type 等 OpenAI 专属字段，多余字段会污染解析
 *   3. tool 角色消息只认 content，可选 tool_name
 */
function adaptMessagesForOllama(messages = []) {
  return messages.map(m => {
    const out = { role: m.role, content: m.content ?? '' };
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map(tc => {
        const fn = tc.function || {};
        let args = fn.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = {}; }
        }
        return { function: { name: fn.name, arguments: args ?? {} } };
      });
    }
    if (m.role === 'tool' && m.tool_name) out.tool_name = m.tool_name;
    return out;
  });
}


/** 粗略估算请求的输入 token 数（字符/4），用于多模型路由的复杂度判定 */
function estimateInputTokens(req) {
  let chars = 0;
  for (const m of (req?.messages || [])) {
    chars += String(m?.content || '').length;
    if (m?.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (req?.tools?.length) chars += JSON.stringify(req.tools).length;
  return Math.ceil(chars / 4);
}

function safeJson(s) {
  if (s == null) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch { return { __raw: String(s) }; }
}

// ---------------------------------------------------------------------------
// mock 后端：可编排的确定性响应，供自测 / 离线演示
// ---------------------------------------------------------------------------
class MockBackend {
  constructor({ script } = {}) {
    this.name = 'mock';
    this.#queue = script ? [...script] : [];
  }
  #queue;

  /** 预置一段响应（测试用） */
  push(resp) { this.#queue.push(resp); }

  async complete(req) {
    if (this.#queue.length) {
      const r = this.#queue.shift();
      const resp = typeof r === 'function' ? r(req) : r;
      return normalizeMock(resp, req);
    }
    // 默认行为：最后一条用户消息原样确认，无工具调用
    const lastUser = [...(req.messages || [])].reverse().find(m => m.role === 'user');
    const text = lastUser ? `[mock] 收到：${String(lastUser.content).slice(0, 120)}` : '[mock] 空请求';
    return { text, toolCalls: [], usage: { input: 0, output: 0 }, stopReason: 'stop' };
  }

  async classify(text, labels) {
    const hit = labels.find(l => String(text).includes(l));
    return hit;
  }
}

function normalizeMock(resp, req) {
  if (typeof resp === 'string') resp = { text: resp };
  const toolCalls = (resp.toolCalls || []).map((tc, i) => ({
    id: tc.id || `call_mock_${Date.now()}_${i}`,
    name: tc.name,
    input: tc.input || {},
  }));
  return {
    text: resp.text ?? '',
    toolCalls,
    usage: resp.usage || { input: 0, output: 0 },
    stopReason: toolCalls.length ? 'tool_calls' : 'stop',
  };
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------
export function createModel(config = {}) {
  const backend = config.backend || 'mock';
  const baseURL = normalizeBase(config.baseURL, DEFAULT_BASE[backend] || OPENAI_DEFAULT);
  const apiKey = config.apiKey || process.env.FUSION_API_KEY || '';
  // ollama 没有通用默认模型名，猜一个只会拿到 404；留空并在请求前明确报错
  const model = config.model || (backend === 'ollama' ? '' : 'gpt-4o-mini');
  const timeoutMs = config.timeoutMs ?? 120_000;
  const mock = new MockBackend({ script: config.script });
  // 多模型路由：simple/complex 两档，按输入规模自动切换，降本。
  const routing = config.routing || null;
  const simpleModel = routing?.simple ? createModel(routing.simple) : null;
  const complexModel = routing?.complex ? createModel(routing.complex) : null;
  const routeThreshold = routing?.threshold ?? 2000;
  const pricing = config.pricing || { input: 0, output: 0 }; // $ per 1k tokens

  async function httpJson(url, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`model backend ${backend} HTTP ${res.status}: ${body.slice(0, 300)}`);
      }
      return await res.json();
    } catch (err) {
      // 超时表现成 AbortError，不包装的话上层只会看到 "This operation was aborted"
      if (err?.name === 'AbortError') throw new Error(`模型请求超时（${timeoutMs}ms）`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const _usage = { calls: 0, input: 0, output: 0, byModel: {} };
  const api = {
    /** 后端名，供日志/诊断 */
    name: routing ? `router(${simpleModel?.name || 'simple'}->${complexModel?.name || 'complex'})` : backend,

    async _completeOnce(req) {
      if (backend === 'mock') return mock.complete(req);

      if (backend === 'ollama') {
        if (!req.model && !model) throw new Error('ollama 后端需要指定模型名（--model <本地模型名>）');
        const pick = req.model || model;
        const json = await httpJson(`${baseURL}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: pick,
            messages: adaptMessagesForOllama(req.messages),
            stream: false,
            // 显式上下文窗口：默认 4096 装不下"系统提示 + 全量工具定义 + 历史"
            options: { num_ctx: req.numCtx || config.numCtx || 8192 },
            tools: req.tools?.length ? req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {} } } })) : undefined,
          }),
        });
        const msg = json?.message || {};
        const toolCalls = (msg.tool_calls || []).map((tc, i) => ({ id: tc.id || `call_${Date.now()}_${i}`, name: tc.function?.name, input: safeJson(tc.function?.arguments) }));
        return {
          text: msg.content ?? '', toolCalls,
          usage: { input: json.prompt_eval_count ?? 0, output: json.eval_count ?? 0 },
          stopReason: toolCalls.length ? 'tool_calls' : 'stop', raw: json,
        };
      }

      // 默认走 OpenAI 兼容协议（覆盖 OpenAI / 豆包 Ark / 硅基流动 / DSH 8787 / 各类代理）
      const json = await httpJson(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(toOpenAIPayload(req, { model, temperature: config.temperature })),
      });
      return fromOpenAI(json);
    },

    /**
     * 基于会话现有 transcript 的"分叉补全"：把会话历史原样重发 + 追加 prompt。
     * 目的：让服务端命中前缀缓存，降本。
     */
    async fork({ transcript, prompt, tools, system }) {
      if (backend === 'mock') return mock.complete({ messages: [...transcript, { role: 'user', content: prompt }] });
      const messages = [...(system ? [{ role: 'system', content: system }] : []), ...transcript, { role: 'user', content: prompt }];
      return api.complete({ messages, tools, model });
    },

    /**
     * 意图/标签分类：数据进，标签出，不带会话上下文。
     * 数据进、标签出，不带会话上下文。
     */
    async classify(text, labels, { instruction } = {}) {
      if (!Array.isArray(labels) || !labels.length) return undefined;
      if (backend === 'mock') return mock.classify(text, labels);

      const sys = instruction || 'You are a strict classifier. Reply with exactly one label from the list. If none fits, reply NONE.';
      const res = await api.complete({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: `LABELS: ${labels.join(' | ')}\n\nTEXT:\n${String(text).slice(0, 4000)}` },
        ],
      });
      const answer = String(res.text || '').trim();
      const hit = labels.find(l => answer === l) || labels.find(l => answer.includes(l));
      return hit;
    },

    /** 用量/成本报告 */
    usage() {
      if (routing && simpleModel && complexModel) {
        const a = simpleModel.usage(); const b = complexModel.usage();
        return { calls: a.calls + b.calls, input: a.input + b.input, output: a.output + b.output,
          byModel: { ...a.byModel, ...b.byModel } };
      }
      return { ..._usage, byModel: { ..._usage.byModel } };
    },
    /** 估算成本（美元）；路由模式下汇总子模型成本 */
    cost() {
      if (routing && simpleModel && complexModel) {
        return simpleModel.cost() + complexModel.cost();
      }
      const u = this.usage();
      return (u.input / 1000) * (pricing.input || 0) + (u.output / 1000) * (pricing.output || 0);
    },
    resetUsage() {
      if (routing && simpleModel && complexModel) {
        simpleModel.resetUsage();
        complexModel.resetUsage();
      }
      _usage.calls = 0; _usage.input = 0; _usage.output = 0; _usage.byModel = {};
    },
    /** 测试注入用 */
    _mock: mock,
  };

  // 包装：多模型路由 + 重试 + 备用服务商切换（镜像 Codebuff streamWithRetry）
  api.complete = async (req) => {
    // 路由：按输入规模选择 simple/complex 子模型（子模型自带重试/用量追踪）
    if (routing && simpleModel && complexModel) {
      const est = estimateInputTokens(req);
      const target = est > routeThreshold ? complexModel : simpleModel;
      return await target.complete(req);
    }
    const target = api;
    const maxRetries = config.retries ?? 2;
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const _r = await target._completeOnce(req);
        // 成本/用量追踪
        _usage.calls += 1;
        _usage.input += _r.usage?.input || 0;
        _usage.output += _r.usage?.output || 0;
        const _mn = target.name || backend;
        if (!_usage.byModel[_mn]) _usage.byModel[_mn] = { calls: 0, input: 0, output: 0 };
        _usage.byModel[_mn].calls += 1;
        _usage.byModel[_mn].input += _r.usage?.input || 0;
        _usage.byModel[_mn].output += _r.usage?.output || 0;
        return _r;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err);
        const retryable = /HTTP (429|408|5\d\d)|超时|fetch failed|ECONN|AbortError/i.test(msg);
        if (!retryable || attempt === maxRetries) break;
        await new Promise(r => setTimeout(r, 800 * Math.pow(2, attempt)));
      }
    }
    // 备用服务商切换（只切一次）
    if (config.fallback && !api._switched) {
      api._switched = true;
      try {
        const fb = createModel({
          backend: config.fallback.backend || backend,
          baseURL: config.fallback.baseURL,
          apiKey: config.fallback.apiKey,
          model: config.fallback.model,
          timeoutMs: config.timeoutMs,
          retries: 1,
        });
        const r = await fb.complete(req);
        // 聚合备用服务商的用量，避免 fallback 调用的 token 不计入统计
        _usage.calls += 1;
        _usage.input += r.usage?.input || 0;
        _usage.output += r.usage?.output || 0;
        const fbName = fb.name || 'fallback';
        if (!_usage.byModel[fbName]) _usage.byModel[fbName] = { calls: 0, input: 0, output: 0 };
        _usage.byModel[fbName].calls += 1;
        _usage.byModel[fbName].input += r.usage?.input || 0;
        _usage.byModel[fbName].output += r.usage?.output || 0;
        return r;
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  };

  return api;
}
