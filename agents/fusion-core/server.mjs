#!/usr/bin/env node
// HTTP 入口：任何平台（Electron / Tauri / 浏览器 / 后端服务 / 小程序）都能用一个 POST 接进来。
// 契约尽量贴 OpenAI 习惯，便于平台侧替换或代理。
//
// 端点：
//   GET  /health                      健康与能力概览
//   GET  /tools                       工具清单
//   GET  /agents                      子代理类型
//   GET  /trace?n=50                  事件轨迹
//   POST /v1/session                  新建会话 {"meta":{...}} -> {sessionId}
//   POST /v1/turn                     跑一个回合 {"sessionId","message"} -> {text,...}
//   POST /v1/turn/stream              同上，SSE 逐事件推送
//   POST /v1/session/compact          压缩上下文
//   POST /v1/tool                     直接调工具（平台侧自定义 UI 用）{"name","input"}
//
//   POST /v1/facts                    写入长期事实
//   GET  /v1/interaction/pending      取走待人工答复的交互请求
//   POST /v1/interaction/answer       回答它 {"id","reply"|"allowed"|"paths"|"skipped"}
//
// 启动：node server.mjs --port 7812 --backend openai --base-url ... --model ...

import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from './src/kernel.mjs';
import { createModel } from './src/model.mjs';
import { SkillRouter } from './src/skills.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));

const args = {};
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n && !n.startsWith('--')) { args[k] = n; i++; } else args[k] = true;
  }
}

const PORT = Number(args.port || process.env.FUSION_PORT || 7812);
const HOST = args.host || '127.0.0.1';
// 鉴权与跨域：默认不开 CORS（JSON 请求会先发预检，预检不通过则浏览器根本发不出请求，
// 这就是挡掉"任意网页打本地内核"的关键），需要浏览器直连时显式给 --allow-origin。
const TOKEN = String(args.token || process.env.FUSION_TOKEN || '');
const ALLOW_ORIGIN = String(args['allow-origin'] || '');

function findSkillsIndex(explicit) {
  if (explicit) return resolve(explicit);
  const c = [
    join(__dir, 'skills', 'index.json'),   // 自带技能库
    join(__dir, 'skills-index.json'),      // 外部索引兜底
  ];
  return c.find(existsSync) || null;
}

const kernelReady = (async () => {
  const _simpleCfg = (args['route-simple-model'] || args['route-simple-base-url']) ? {
    backend: args['route-simple-backend'] || args.backend || 'openai',
    baseURL: args['route-simple-base-url'] || args['base-url'] || undefined,
    apiKey: args['route-simple-api-key'] || args['api-key'] || undefined,
    model: args['route-simple-model'] || args.model || undefined,
  } : null;
  const _complexCfg = (args['route-complex-model'] || args['route-complex-base-url']) ? {
    backend: args['route-complex-backend'] || args.backend || 'openai',
    baseURL: args['route-complex-base-url'] || args['base-url'] || undefined,
    apiKey: args['route-complex-api-key'] || args['api-key'] || undefined,
    model: args['route-complex-model'] || args.model || undefined,
  } : null;
  const model = createModel({
    backend: args.backend || 'mock',
    baseURL: args['base-url'] || undefined,
    apiKey: args['api-key'] || undefined,
    model: args.model || undefined,
    retries: args.retries ? Number(args.retries) : 2,
    fallback: (args['fallback-base-url'] || args['fallback-model']) ? {
      backend: args['fallback-backend'] || args.backend || 'openai',
      baseURL: args['fallback-base-url'] || undefined,
      apiKey: args['fallback-api-key'] || undefined,
      model: args['fallback-model'] || undefined,
    } : undefined,
    routing: (_simpleCfg && _complexCfg) ? {
      simple: _simpleCfg,
      complex: _complexCfg,
      threshold: args['route-threshold'] ? Number(args['route-threshold']) : 2000,
    } : undefined,
  });

  const indexPath = findSkillsIndex(args['skills-index']);
  let skills = null;
  if (indexPath && !args['no-skills']) {
    skills = new SkillRouter({ indexPath });
    try { await skills.load(); } catch { skills = null; }
  }

  const k = await FusionKernel.create({
    model,
    skills,
    dataDir: args['no-store'] ? undefined : resolve(args['data-dir'] || join(__dir, '.data')),
    workspace: resolve(args.workspace || process.cwd()),
    permissionMode: args['permission'] || 'auto',
    maxSteps: args['max-steps'] ? Number(args['max-steps']) : undefined,
    readOnly: !!args['read-only'],
    planMode: !!args['plan-mode'],
  });

  activeKernel = k;
  if (!args['no-interaction']) k.interaction.setBridge(queueInteraction);
  return k;
})();

const sessions = new Map();        // 真实会话 id -> session
const aliases = new Map();         // 调用方自带的 id -> 真实会话 id
const pendingSessions = new Map(); // 调用方 id -> 建会话中的 Promise

// 待人工答复的交互请求。HTTP 入口没有终端，只能把问题挂出来等平台来答：
//   GET /v1/interaction/pending 取走
//   POST /v1/interaction/answer 回答
// 没人答就超时按跳过处理，绝不让回合无限挂住。
const interactions = new Map();
const INTERACT_TIMEOUT_MS = Number(args['interact-timeout'] || 0) > 0
  ? Number(args['interact-timeout']) * 1000
  : 5 * 60 * 1000;

let activeKernel = null;

function queueInteraction(req) {
  return new Promise((resolve) => {
    // 两头各有一个超时：内核那边按自己的上限等，服务端这边也得有个兜底。
    // 取更短的那个 —— 否则服务端配了 2 秒，却因为内核传了 10 分钟而真挂 10 分钟。
    const hubTtl = Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : Infinity;
    const ttl = Math.min(hubTtl, INTERACT_TIMEOUT_MS);
    const entry = {
      id: req.id,
      kind: req.kind,
      payload: req.payload,
      scopeKey: req.scopeKey,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl,
      resolve: null,
    };
    const finish = (value) => {
      clearTimeout(entry.timer);
      interactions.delete(req.id);
      resolve(value);
    };
    entry.timer = setTimeout(() => finish({ skipped: true, reason: 'timeout' }), ttl);
    if (entry.timer.unref) entry.timer.unref();
    entry.resolve = finish;
    interactions.set(req.id, entry);

    // 同步推一条事件，SSE 前端能立刻把问题渲染出来，不用轮询
    try { activeKernel?.bus?.emitSync?.('interaction.request', { id: entry.id, kind: entry.kind, payload: entry.payload }); }
    catch { /* 事件推不出去不影响问答本身 */ }
  });
}

/** 待答请求的对外形态：只给平台需要的东西，不带内部句柄 */
function pendingInteractionView(e) {
  return {
    id: e.id, kind: e.kind, payload: e.payload, scopeKey: e.scopeKey,
    createdAt: e.createdAt, expiresAt: e.expiresAt, ttlMs: Math.max(0, e.expiresAt - Date.now()),
  };
}

/**
 * 取会话：同一 sessionId 并发请求必须复用同一个会话，
 * 否则每次请求各建一个会话、记忆互不可见（与 CLI 侧同一类竞态）。
 * 别把调用方 id 直接塞进 sessions，否则同一个会话占两个键，/health 的计数会翻倍。
 */
async function getSession(kernel, sessionId) {
  const sid = sessionId || null;
  if (sid) {
    if (sessions.has(sid)) return sessions.get(sid);
    const real = aliases.get(sid);
    if (real && sessions.has(real)) return sessions.get(real);
    if (pendingSessions.has(sid)) return pendingSessions.get(sid);
  }

  const p = kernel.createSession({ meta: { platform: 'http', cwd: process.cwd() } })
    .then((s) => {
      sessions.set(s.id, s);
      if (sid && sid !== s.id) aliases.set(sid, s.id);
      if (sid) pendingSessions.delete(sid);
      return s;
    })
    .catch((e) => { if (sid) pendingSessions.delete(sid); throw e; });

  if (sid) { pendingSessions.set(sid, p); return p; }
  return p;
}

function json(res, code, body, origin) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(JSON.stringify(body)),
  };
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = 'content-type,x-fusion-token,authorization';
    headers['access-control-allow-methods'] = 'GET,POST,OPTIONS';
  }
  if (code === 204) { res.writeHead(204, headers); res.end(); return; }
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid json body')); }
    });
    req.on('error', reject);
  });
}

let originForReply = null;

const server = createServer(async (req, res) => {
  try {
    // URL 解析也在 try 内：畸形请求行会抛，放在外面就是一次未捕获的 Promise 拒绝，
    // Node 直接当致命错误把整个进程杀掉
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    const origin = ALLOW_ORIGIN
      ? (ALLOW_ORIGIN === '*' ? (req.headers.origin || '*') : ALLOW_ORIGIN)
      : null;
    originForReply = origin;

    if (req.method === 'OPTIONS') { json(res, 204, null, origin); return; }

    if (TOKEN) {
      const got = String(
        req.headers['x-fusion-token']
        || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
        || '',
      );
      if (got !== TOKEN) { json(res, 401, { ok: false, error: 'unauthorized' }, origin); return; }
    }

    const kernel = await kernelReady;

    if (req.method === 'GET' && path === '/health') {
      return json(res, 200, {
        ok: true,
        model: kernel.model.name,
        skills: kernel.skills?.count ?? 0,
        tools: kernel.tools.list().length,
        agents: kernel.agents.list().map(a => a.name),
        sessions: sessions.size,
        pendingInteractions: interactions.size,
        uptimeSec: Math.round(process.uptime()),
      }, origin);
    }

    if (req.method === 'GET' && path === '/tools') return json(res, 200, { tools: kernel.tools.list() }, origin);

    // 交互请求的取走 / 回答
    if (req.method === 'GET' && path === '/v1/interaction/pending') {
      return json(res, 200, { pending: [...interactions.values()].map(pendingInteractionView) }, origin);
    }
    if (req.method === 'POST' && path === '/v1/interaction/answer') {
      const body = await readBody(req);
      const entry = interactions.get(body.id);
      if (!entry) return json(res, 404, { ok: false, error: '没有这个待答请求（可能已超时或已回答）' }, origin);
      const { id, ...answer } = body;
      entry.resolve(answer);
      kernel.bus.emitSync('interaction.answered', { id, kind: entry.kind, outcome: answer.skipped ? 'skipped' : 'answered' });
      return json(res, 200, { ok: true, id }, origin);
    }
    if (req.method === 'GET' && path === '/agents') return json(res, 200, { agents: kernel.agents.list() }, origin);
    if (req.method === 'GET' && path === '/trace') return json(res, 200, { events: kernel.bus.log(Number(url.searchParams.get('n') || 50)) }, origin);

    if (req.method === 'POST' && path === '/v1/session') {
      const body = await readBody(req);
      const s = await kernel.createSession({ meta: body.meta || {}, skills: body.skills || [], tools: body.tools || null, identity: body.identity });
      sessions.set(s.id, s);
      if (body.sessionId) aliases.set(String(body.sessionId), s.id);
      if (body.facts && typeof body.facts === 'object') kernel.setFacts(s, body.facts);
      return json(res, 200, { sessionId: s.id }, origin);
    }

    if (req.method === 'POST' && path === '/v1/turn') {
      const body = await readBody(req);
      if (!body.message) return json(res, 400, { ok: false, error: 'message required' }, origin);
      const s = await getSession(kernel, body.sessionId);
      const r = await kernel.runTurn(s, String(body.message), { planFirst: !!body.plan });
      return json(res, 200, {
        ok: r.ok, sessionId: s.id, text: r.text, error: r.error,
        steps: r.steps, toolCalls: r.toolCalls, usage: r.usage, stopReason: r.stopReason,
      }, origin);
    }

    if (req.method === 'POST' && path === '/v1/turn/stream') {
      const body = await readBody(req);
      if (!body.message) return json(res, 400, { ok: false, error: 'message required' }, origin);
      const s = await getSession(kernel, body.sessionId);

      const headers = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      };
      if (origin) headers['access-control-allow-origin'] = origin;
      res.writeHead(200, headers);

      let closed = false;
      req.on('close', () => { closed = true; });
      const send = (event, payload) => {
        if (closed || res.writableEnded) return;
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { closed = true; }
      };
      send('session', { sessionId: s.id });

      const r = await kernel.runTurn(s, String(body.message), {
        planFirst: !!body.plan,
        onEvent: (rec) => send('kernel', rec),
      });
      send('final', { ok: r.ok, text: r.text, error: r.error, steps: r.steps, usage: r.usage });
      if (!closed && !res.writableEnded) res.end();
      return;
    }

    if (req.method === 'POST' && path === '/v1/session/compact') {
      const body = await readBody(req);
      const s = await getSession(kernel, body.sessionId);
      const r = await kernel.compact(s, { keepRecent: body.keepRecent });
      return json(res, 200, r, origin);
    }

    if (req.method === 'POST' && path === '/v1/facts') {
      const body = await readBody(req);
      const s = await getSession(kernel, body.sessionId);
      if (body.facts && typeof body.facts === 'object') kernel.setFacts(s, body.facts);
      return json(res, 200, { ok: true, facts: kernel.state.get('facts', { ns: `session:${s.id}`, fallback: {} }) }, origin);
    }

    if (req.method === 'POST' && path === '/v1/tool') {
      const body = await readBody(req);
      if (!body.name) return json(res, 400, { ok: false, error: 'name required' }, origin);
      const r = await kernel.tools.call(body.name, body.input || {}, { source: 'http' });
      return json(res, 200, r, origin);
    }

    json(res, 404, { ok: false, error: `no route: ${req.method} ${path}` }, origin);
  } catch (err) {
    json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }, originForReply);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`fusion-agent http listening on http://${HOST}:${PORT}`);
  console.log(`  health: GET /health | turn: POST /v1/turn {"message":"..."}`);
  console.log('  interaction: GET /v1/interaction/pending 取问题，POST /v1/interaction/answer 回答（不答则超时按跳过）');
  if (TOKEN) console.log('  auth: 需要 x-fusion-token 头');
  if (ALLOW_ORIGIN) console.log(`  cors: ${ALLOW_ORIGIN}`);
});
