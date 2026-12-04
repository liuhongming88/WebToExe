// 工具运行时 + 权限门：list / check / call / register / unregister
//
// 融合裁决（重要）：
//   权限判定必须是模型之外的独立器官：多数实现是模型说调就调，
//   这里统一强制走权限门，且安全默认 = deny（未授权一律拒）。
//   这样任意平台接进来，工具面都是可控的，不会因为换了模型就把机器交代出去。

export const DECISION = Object.freeze({ ALLOW: 'allow', ASK: 'ask', DENY: 'deny' });
export const CEILING = Object.freeze({ READ: 'read', WRITE: 'write', EXEC: 'exec', NET: 'net' });

export class ToolRegistry {
  #tools = new Map();       // name -> spec
  #allow = new Set();       // 显式放行的工具名 / 通配前缀
  #deny = new Set();        // 显式禁止
  #onAsk;                   // 待确认回调：({name, input, ctx}) => Promise<boolean>
  #audit = [];              // 调用审计
  #auditLimit;
  #cache = new Map();        // 工具结果缓存（仅 read 档）
  #cacheTtl;

  constructor({ onAsk, allow = [], deny = [], auditLimit = 300, cacheTtlMs = 0 } = {}) {
    this.#onAsk = onAsk;                 // 不提供则 ask 视为 deny（安全默认）
    for (const a of allow) this.#allow.add(a);
    for (const d of deny) this.#deny.add(d);
    this.#auditLimit = auditLimit;
    this.#cacheTtl = Math.max(0, Number(cacheTtlMs) || 0);
  }

  /**
   * 注册工具。
   * @param {object} spec
   * @param {string} spec.name            工具名（暴露给模型的唯一名，建议 snake_case）
   * @param {string} spec.description     给模型看的能力描述
   * @param {object} spec.inputSchema     JSON Schema（OpenAI tools 规范）
   * @param {Function} spec.handler       async (input, ctx) => result
   * @param {string} spec.ceiling         权限上限：read | write | exec | net
   * @param {string} spec.decision        默认判定：allow | ask | deny（默认 ask）
   * @param {string[]} spec.tags         分类标签（如 ['fs','read']）
   */
  register(spec) {
    if (!spec?.name) throw new Error('tool.name is required');
    if (typeof spec.handler !== 'function') throw new Error(`tool ${spec.name}: handler must be function`);
    if (this.#tools.has(spec.name)) throw new Error(`tool ${spec.name} already registered`);
    this.#tools.set(spec.name, {
      name: spec.name,
      description: spec.description || '',
      inputSchema: spec.inputSchema || { type: 'object', properties: {} },
      handler: spec.handler,
      ceiling: spec.ceiling || CEILING.READ,
      decision: spec.decision || DECISION.ASK,
      tags: spec.tags || [],
      _calls: 0,
    });
    return this;
  }

  unregister(name) { return this.#tools.delete(name); }

  /** 供模型看的工具清单（只暴露必要的，不含 handler） */
  list({ filter } = {}) {
    const out = [];
    for (const t of this.#tools.values()) {
      if (filter && !filter(t)) continue;
      out.push({ name: t.name, description: t.description, inputSchema: t.inputSchema, ceiling: t.ceiling, tags: t.tags });
    }
    return out;
  }

  /**
   * 权限判定（模型之外的独立决策）。
   * 顺序：显式 deny > 显式 allow > 工具自身 decision > 全局 ask
   * @returns {{decision:string, reason?:string, rule?:string, ceiling?:string}}
   */
  check(name, input = undefined, ctx = undefined) {
    const tool = this.#tools.get(name);
    if (!tool) {
      return { decision: DECISION.DENY, reason: `未注册的工具: ${name}`, rule: 'not_registered' };
    }
    if (this.#matchRule(this.#deny, name)) {
      return { decision: DECISION.DENY, reason: '命中禁止名单', rule: 'denylist', ceiling: tool.ceiling };
    }
    if (this.#matchRule(this.#allow, name)) {
      return { decision: DECISION.ALLOW, rule: 'allowlist', ceiling: tool.ceiling };
    }
    return { decision: tool.decision, rule: 'tool_default', ceiling: tool.ceiling };
  }

  /**
   * 执行工具：先过权限门，再跑 handler。
   * @returns {Promise<{ok:boolean, value?:any, error?:string, decision:string}>}
   * 注意：本方法永不抛异常，失败以 ok:false 返回，让回合循环继续而不是崩。
   */
  async call(name, input = {}, ctx = undefined) {
    const verdict = this.check(name, input, ctx);
    const startedAt = Date.now();

    // 写/执行/网络工具一执行就失效缓存（结果可能已变化）
    const toolMeta = this.#tools.get(name);
    if (toolMeta && toolMeta.ceiling !== CEILING.READ) this.#cache.clear();

    const cacheKey = (this.#cacheTtl > 0 && toolMeta?.ceiling === CEILING.READ)
      ? `${name}\u0001${JSON.stringify(input ?? {})}` : null;
    if (cacheKey) {
      const cached = this.#cache.get(cacheKey);
      if (cached && cached.expires > Date.now()) {
        return { ...cached.value, cached: true };
      }
    }

    if (verdict.decision === DECISION.DENY) {
      this.#record({ name, input, decision: verdict.decision, ok: false, error: verdict.reason, ms: 0 });
      return { ok: false, error: `权限拒绝：${verdict.reason}`, decision: verdict.decision };
    }

    if (verdict.decision === DECISION.ASK) {
      let approved = false;
      if (typeof this.#onAsk === 'function') {
        try { approved = await this.#onAsk({ name, input, ctx, ceiling: verdict.ceiling }); }
        catch { approved = false; }
      }
      if (!approved) {
        this.#record({ name, input, decision: 'ask->denied', ok: false, error: '用户未授权', ms: 0 });
        return { ok: false, error: '用户未授权执行该工具', decision: DECISION.DENY };
      }
    }

    const tool = this.#tools.get(name);
    tool._calls += 1;

    // handler 可以在执行中"申请升级授权"（抛 code=NEED_APPROVAL）：
    // 典型场景 = 严档下模型要求穿过一个指向工作区外的链接。
    // 这时停下来问一次用户，批准后带 allowLinkOutside 重跑一次，不批准就拒。只准升级一次，防死循环。
    const tryHandler = async (extraCtx) => {
      try {
        const value = await tool.handler(input, extraCtx === undefined ? ctx : extraCtx);
        this.#record({ name, input, decision: verdict.decision, ok: true, ms: Date.now() - startedAt });
        return { ok: true, value, decision: verdict.decision };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#record({ name, input, decision: verdict.decision, ok: false, error: msg, ms: Date.now() - startedAt });
        return { ok: false, error: msg, decision: verdict.decision, escalation: err?.code === 'NEED_APPROVAL' ? err : undefined };
      }
    };

    const first = await tryHandler(undefined);
    if (cacheKey && first?.ok && !first.escalation) {
      this.#cache.set(cacheKey, { value: first, expires: Date.now() + this.#cacheTtl });
    }
    if (!first.escalation) return first;

    const esc = first.escalation;
    if (typeof this.#onAsk !== 'function') {
      this.#record({ name, input, decision: 'escalate->no-approver', ok: false, error: '无授权回调', ms: Date.now() - startedAt });
      return { ok: false, error: `需要用户授权但未配置授权回调：${esc.reason || esc.message}`, decision: DECISION.DENY };
    }

    let approved = false;
    try {
      approved = await this.#onAsk({ name, input, ctx, escalation: 'link-outside', reason: esc.reason || esc.message, realPath: esc.realPath });
    } catch { approved = false; }

    if (!approved) {
      this.#record({ name, input, decision: 'escalate->denied', ok: false, error: '用户未授权', ms: Date.now() - startedAt });
      return { ok: false, error: `用户未授权：${esc.reason || esc.message}`, decision: DECISION.DENY };
    }

    const retryCtx = { ...(ctx || {}), allowLinkOutside: true, __escalated: true };
    const second = await tryHandler(retryCtx);
    if (cacheKey && second?.ok && !second.escalation) {
      this.#cache.set(cacheKey, { value: { ...second, decision: 'ask->approved' }, expires: Date.now() + this.#cacheTtl });
    }
    return second.escalation ? { ok: false, error: second.error, decision: DECISION.DENY } : { ...second, decision: 'ask->approved' };
  }

  /** 给模型用的 tools 定义（OpenAI 格式） */
  toModelTools(opts) {
    return this.list(opts).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }

  audit(limit = 30) { return this.#audit.slice(-limit); }

  /** 清空工具结果缓存（测试/手动失效用） */
  clearCache() { this.#cache.clear(); return true; }
  get cacheSize() { return this.#cache.size; }

  #matchRule(set, name) {
    if (set.has(name)) return true;
    for (const p of set) if (p.endsWith('*') && name.startsWith(p.slice(0, -1))) return true;
    return false;
  }

  #record(entry) {
    this.#audit.push({ at: Date.now(), ...entry });
    if (this.#audit.length > this.#auditLimit) this.#audit.shift();
  }
}

// ---------------------------------------------------------------------------
// 内置基础工具：文件读写 + 求值兜底（任何平台都能用的最小工具面）
// 这些是"骨架层"的落地形态，其他工具（浏览器、代码执行、MCP、computer-use）按需注册。
// ---------------------------------------------------------------------------

import { readdir, stat, readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, dirname, basename } from 'node:path';

const realpathSafe = async (p) => { try { return await realpath(p); } catch { return null; } };

/**
 * 找出路径的真实落点：目标可能还不存在（写新文件），
 * 所以从它往上找最近一个已存在的祖先，跟随它的真实路径，再把剩余段拼回去。
 */
async function realTargetOf(target) {
  let cur = target;
  const rest = [];
  for (;;) {
    const real = await realpathSafe(cur);
    if (real) return rest.length ? join(real, ...rest) : real;
    const parent = dirname(cur);
    if (parent === cur) return null;
    rest.unshift(basename(cur));
    cur = parent;
  }
}

/**
 * 把用户/模型给的路径解析为工作区内的绝对路径；越界一律抛错。
 *
 * 两层判定：
 *   1) 字符串层：跨盘符时 path.relative('E:\\a','C:\\b') 返回绝对路径而非 '..'，
 *      旧检查会直接放行。正确判据是 rel 为空，或 不以 '..' 开头 **且不是绝对路径**。
 *   2) 真实落点层：工作区里一个指向区外的 junction/symlink，字符串层看着完全正常
 *      （rel = 'link\\hosts'），但文件系统会跟着链接跳到区外去读。
 *      默认从严：跟到最后看真实落点，落在区外一律拒。
 *
 * @param {object} opts
 * @param {boolean} opts.allowLinkOutside  单次放行（升级授权后由权限门注入）
 * @param {'strict'|'auto'|'loose'} opts.linkMode
 *        strict = 指向区外时申请用户授权（批准才放行）
 *        auto   = 自动拒绝
 *        loose  = 完全允许，不做真实落点判定
 */
async function resolveInside(root, inputPath, { allowLinkOutside = false, linkMode = 'auto' } = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw new Error('path 不能为空');
  const raw = inputPath.trim();

  // UNC / 设备路径一律拒绝
  if (/^[\\/]{2}/.test(raw) || raw.startsWith('\\\\?\\')) {
    throw new Error(`路径越界，禁止 UNC/设备路径: ${raw}`);
  }

  const rootAbs = resolve(root);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(rootAbs, raw);
  const rel = relative(rootAbs, target);

  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..')) {
    throw new Error(`路径越界，仅允许工作区内访问: ${target}`);
  }
  if (rel === '') return target;
  if (allowLinkOutside || linkMode === 'loose') return target;

  // 默认从严：跟随链接判真实落点
  // 注意 root 本身也可能还不存在（首次写入新工作区），必须用同一套"最近的已存在祖先"算法，
  // 否则 root 会用不存在路径、target 用真实路径，两边基准不一致，正常写入也会被判越界
  const rootReal = (await realTargetOf(rootAbs)) || rootAbs;
  const real = await realTargetOf(target);
  if (real) {
    const realRel = relative(rootReal, real);
    if (realRel !== '' && (realRel.startsWith('..') || isAbsolute(realRel))) {
      if (linkMode === 'strict') {
        // 严档：不直接拒，交给权限门问用户，批准后带 allowLinkOutside 重跑
        const e = new Error(`链接指向工作区外: ${target} -> ${real}`);
        e.code = 'NEED_APPROVAL';
        e.reason = '工具要访问工作区外的内容（经由工作区内的软链接）';
        e.realPath = real;
        throw e;
      }
      throw new Error(`路径越界，链接指向工作区外: ${target} -> ${real}`);
    }
  }
  return target;
}

/** 粗判二进制：前 4096 字节里出现 NUL，或控制字符占比过高 */
function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  if (!n) return false;
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) ctrl++;
  }
  return ctrl / n > 0.1;
}

/**
 * @param {'strict'|'auto'|'loose'} permissionMode
 *   strict = 严：读写都要用户允许，链接指向区外也要用户允许
 *   auto   = 中：读自动放行、写要用户允许、链接指向区外自动拒绝
 *   loose  = 宽：读写全自动，链接不做真实落点判定
 */
import { dangerOf } from './security.mjs';
import { lineDiff } from './diff.mjs';

export function registerBuiltinTools(registry, { fsRoot, workspace, permissionMode = 'auto', readOnly = false, planMode = false, store = null, longTerm = null, onAsk = null, maxToolOutput = 20000, cacheTtlMs = 0 } = {}) {
  const root = resolve(fsRoot || workspace || process.cwd());
  const mode = ['strict', 'auto', 'loose'].includes(permissionMode) ? permissionMode : 'auto';
  const writable = !(readOnly || planMode);
  const guard = { linkMode: mode };
  const allowOf = (ctx) => ({ ...guard, allowLinkOutside: ctx?.allowLinkOutside === true });
  const readDecision = mode === 'strict' ? DECISION.ASK : DECISION.ALLOW;
  const writeDecision = mode === 'loose' ? DECISION.ALLOW : DECISION.ASK;

  registry.register({
    name: 'fs_list',
    description: '列出目录下的文件与子目录（只读）。默认只列一层；要看子目录，要么把 dir 指到子目录，要么把 depth 设成 2 及以上做递归。',
    ceiling: CEILING.READ,
    decision: readDecision,
    tags: ['fs', 'read'],
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '相对工作区根的目录，默认 "."' },
        depth: { type: 'number', description: '递归深度：1=仅直接子项（默认），2=含子目录一层' },
        maxItems: { type: 'number', description: '条目上限，默认 1200，超出即截断并标记 truncated' },
      },
      required: [],
    },
    async handler({ dir = '.', depth = 1, maxItems = 1200 }, ctx) {
      const abs = await resolveInside(root, dir, allowOf(ctx));
      const items = [];
      const maxDepth = Math.max(1, Math.min(Number(depth) || 1, 4));
      // 必须有条目上限：递归扫到 node_modules 这类目录一次能吐几万条，直接把上下文撑爆
      const limit = Math.max(1, Math.min(Number(maxItems) || 1200, 5000));
      let truncated = false;

      async function walk(cur, level) {
        if (items.length >= limit) { truncated = true; return; }
        const entries = await readdir(cur, { withFileTypes: true });
        for (const e of entries) {
          if (items.length >= limit) { truncated = true; return; }
          const full = join(cur, e.name);
          const st = await stat(full).catch(() => null);
          items.push({
            path: relative(abs, full).split(/[\\/]/).join('/'),
            type: e.isDirectory() ? 'dir' : 'file',
            size: st?.size ?? 0,
          });
          if (e.isDirectory() && level < maxDepth) await walk(full, level + 1);
        }
      }
      await walk(abs, 1);
      return { dir: abs, depth: maxDepth, count: items.length, truncated, items };
    },
  });

  registry.register({
    name: 'fs_read',
    description: '读取文本文件内容（只读，自动截断超长文件）。',
    ceiling: CEILING.READ,
    decision: readDecision,
    tags: ['fs', 'read'],
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
    async handler({ path, maxChars = 20_000 }, ctx) {
      const cap = Math.max(1, Math.min(Number(maxChars) || 20_000, 200_000));
      const abs = await resolveInside(root, path, allowOf(ctx));
      const buf = await readFile(abs);
      // 二进制按 utf8 读会变成一大串乱码，既没用又占上下文，直接挡掉
      if (looksBinary(buf)) {
        return { path: abs, binary: true, bytes: buf.length, chars: 0, truncated: false, text: `[二进制文件，${buf.length} 字节，未按文本读取]` };
      }
      const text = buf.toString('utf8');
      const truncated = text.length > cap;
      return { path: abs, chars: text.length, truncated, text: truncated ? text.slice(0, cap) : text };
    },
  });

  if (writable) registry.register({
    name: 'fs_write',
    description: '写入文本文件（覆盖）。写操作默认需要确认（宽档下自动放行）。',
    ceiling: CEILING.WRITE,
    decision: writeDecision,
    tags: ['fs', 'write'],
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    async handler({ path, content }, ctx) {
      if (typeof content !== 'string') throw new Error('content 必须是字符串');
      const abs = await resolveInside(root, path, allowOf(ctx));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, 'utf8');
      return { path: abs, bytes: Buffer.byteLength(content, 'utf8') };
    },
  });

  // ---- 只读/计划模式闸门：只读模式下不注册任何写/执行工具 ----
  if (writable) {
    // fs_edit：单文件搜索替换（三档匹配：精确/归一化/忽略空白）
    registry.register({
      name: 'fs_edit',
      description: '在单个文件内做搜索替换（SEARCH/REPLACE），返回 diff 统计。',
      ceiling: CEILING.WRITE,
      decision: writeDecision,
      tags: ['fs', 'write', 'edit'],
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, search: { type: 'string' }, replace: { type: 'string' } }, required: ['path', 'search', 'replace'] },
      async handler({ path, search, replace }, ctx) {
        const abs = await resolveInside(root, path, allowOf(ctx));
        const original = await readFile(abs, 'utf8');
        // 精确匹配
        let idx = original.indexOf(search);
        if (idx === -1) {
          // 归一化：逐行 trim 后匹配
          const lines = original.split('\n');
          const sLines = search.split('\n').map(l => l.trim()).filter(Boolean);
          let start = -1;
          outer: for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim() !== sLines[0]) continue;
            let ok = true;
            for (let k = 1; k < sLines.length; k++) {
              if (i + k >= lines.length || lines[i + k].trim() !== sLines[k]) { ok = false; break; }
            }
            if (ok) { start = i; break; }
          }
          if (start === -1) throw new Error('SEARCH 片段未找到');
          const indent = lines[start].match(/^\s*/)[0];
          const newLines = [...lines];
          const replLines = replace.split('\n').map(l => l.trim() === '' ? '' : indent + l.trimStart());
          newLines.splice(start, sLines.length, ...replLines);
          const newContent = newLines.join('\n');
          const diff = lineDiff(original, newContent);
          if (store) await store.saveSnapshot({ filePath: path, oldContent: original, newContent, cwd: root });
          await writeFile(abs, newContent, 'utf8');
          return { path: abs, applied: 1, added: diff.added, removed: diff.removed };
        }
        const newContent = original.slice(0, idx) + replace + original.slice(idx + search.length);
        const diff = lineDiff(original, newContent);
        if (store) await store.saveSnapshot({ filePath: path, oldContent: original, newContent, cwd: root });
        await writeFile(abs, newContent, 'utf8');
        return { path: abs, applied: 1, added: diff.added, removed: diff.removed };
      },
    });

    // apply_patch：多块 SEARCH/REPLACE
    registry.register({
      name: 'apply_patch',
      description: '应用多块 SEARCH/REPLACE 补丁（全有或全无）。',
      ceiling: CEILING.WRITE,
      decision: writeDecision,
      tags: ['fs', 'write', 'patch'],
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, patch: { type: 'string' } }, required: ['path', 'patch'] },
      async handler({ path, patch }, ctx) {
        const abs = await resolveInside(root, path, allowOf(ctx));
        const original = await readFile(abs, 'utf8');
        // 解析块
        const blocks = [];
        const re = /<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g;
        let m;
        while ((m = re.exec(patch)) !== null) blocks.push({ search: m[1], replace: m[2] });
        if (!blocks.length) throw new Error('未解析到任何 SEARCH/REPLACE 块');
        let body = original;
        let applied = 0;
        for (const b of blocks) {
          const idx = body.indexOf(b.search);
          if (idx === -1) throw new Error(`SEARCH 片段未找到: ${b.search.slice(0, 60)}`);
          body = body.slice(0, idx) + b.replace + body.slice(idx + b.search.length);
          applied++;
        }
        const diff = lineDiff(original, body);
        if (store) await store.saveSnapshot({ filePath: path, oldContent: original, newContent: body, cwd: root });
        await writeFile(abs, body, 'utf8');
        return { path: abs, applied, added: diff.added, removed: diff.removed };
      },
    });

    // run_command：执行 shell 命令，危险命令需确认
    registry.register({
      name: 'run_command',
      description: '在工作区执行 shell 命令（编译/测试/脚本）。危险命令需用户确认。',
      ceiling: CEILING.EXEC,
      decision: writeDecision,
      tags: ['exec', 'shell'],
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['command'] },
      async handler({ command, timeoutMs = 120000 }, ctx) {
        const danger = dangerOf(command);
        if (danger.level === 'dangerous') {
          if (typeof onAsk !== 'function') throw new Error(`危险命令需确认但无授权回调：${danger.reason}`);
          const approved = await onAsk({ name: 'run_command', input: { command }, ctx, escalation: 'dangerous', reason: danger.reason });
          if (!approved) throw new Error('用户拒绝执行危险命令');
        }
        const { spawn } = await import('node:child_process');
        const cap = Math.max(1000, Math.min(Number(maxToolOutput) || 20000, 200000));
        return await new Promise((resolveP, rejectP) => {
          const child = spawn(command, { shell: true, cwd: root, env: process.env });
          let out = '', err = '';
          const timer = setTimeout(() => { try { child.kill(); } catch {} rejectP(new Error(`命令超时（${timeoutMs}ms）`)); }, timeoutMs);
          child.stdout.on('data', d => { if (out.length < cap) out += d.toString(); });
          child.stderr.on('data', d => { if (err.length < cap) err += d.toString(); });
          child.on('error', e => { clearTimeout(timer); rejectP(e); });
          child.on('close', code => {
            clearTimeout(timer);
            const truncated = out.length >= cap || err.length >= cap;
            // 头尾保留：错误摘要常在末尾，纯头截断会丢失关键信息
            const clip = (s) => s.length <= cap ? s : s.slice(0, Math.floor(cap * 0.6)) + '\n…（中间省略）…\n' + s.slice(s.length - Math.ceil(cap * 0.4));
            resolveP({ command, exitCode: code, stdout: clip(out), stderr: clip(err), truncated, danger: danger.level });
          });
        });
      },
    });
  }

  // ---- 只读工具（始终可用） ----
  registry.register({
    name: 'fs_search',
    description: '在工作区文件中按正则搜索，返回匹配行与上下文。',
    ceiling: CEILING.READ,
    decision: DECISION.ALLOW,
    tags: ['fs', 'read', 'search'],
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, glob: { type: 'string' }, maxResults: { type: 'number' }, contextLines: { type: 'number' } }, required: ['pattern'] },
    async handler({ pattern, glob: g = '**/*', maxResults = 50, contextLines = 2 }, ctx) {
      const { readdir } = await import('node:fs/promises');
      const re = new RegExp(pattern, 'i');
      const results = [];
      const limit = Math.max(1, Math.min(Number(maxResults) || 50, 500));
      async function walk(dir) {
        if (results.length >= limit) return;
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (results.length >= limit) return;
          const full = join(dir, e.name);
          if (e.isDirectory()) { await walk(full); continue; }
          if (e.name.startsWith('.') ) continue;
          let text;
          try { text = await readFile(full, 'utf8'); } catch { continue; }
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && results.length < limit; i++) {
            if (re.test(lines[i])) {
              const start = Math.max(0, i - contextLines);
              const end = Math.min(lines.length, i + contextLines + 1);
              results.push({ file: relative(root, full).split(/[\\/]/).join('/'), line: i + 1, match: lines[i], context: lines.slice(start, end).join('\n') });
            }
          }
        }
      }
      await walk(root);
      return { pattern, count: results.length, results };
    },
  });

  registry.register({
    name: 'glob',
    description: '按 glob 模式列出匹配文件。',
    ceiling: CEILING.READ,
    decision: DECISION.ALLOW,
    tags: ['fs', 'read', 'glob'],
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
    async handler({ pattern }) {
      const { readdir } = await import('node:fs/promises');
      const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      const out = [];
      async function walk(dir, base) {
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = join(dir, e.name);
          const rel = relative(root, full).split(/[\\/]/).join('/');
          if (e.isDirectory()) await walk(full, base); else if (re.test(rel) || re.test(e.name)) out.push(rel);
        }
      }
      await walk(root, root);
      return { pattern, count: out.length, files: out.slice(0, 500) };
    },
  });

  registry.register({
    name: 'git_info',
    description: '获取 git 状态/日志/diff（只读）。',
    ceiling: CEILING.READ,
    decision: DECISION.ALLOW,
    tags: ['git', 'read'],
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'log', 'diff'] }, n: { type: 'number' } } },
    async handler({ action = 'status', n = 10 }) {
      const { spawn } = await import('node:child_process');
      const args = action === 'log' ? ['log', '--oneline', `-${n}`] : action === 'diff' ? ['diff', '--stat'] : ['status', '--short'];
      return await new Promise((resolveP, rejectP) => {
        const child = spawn('git', args, { cwd: root });
        let out = '', err = '';
        child.stdout.on('data', d => out += d);
        child.stderr.on('data', d => err += d);
        child.on('error', e => rejectP(e));
        child.on('close', code => resolveP({ action, exitCode: code, output: out.trim() || err.trim() }));
      });
    },
  });

  // 快照撤销工具
  registry.register({
    name: 'undo_snapshot',
    description: '撤销最近一次文件快照（恢复原内容）。',
    ceiling: CEILING.WRITE,
    decision: writeDecision,
    tags: ['fs', 'write', 'undo'],
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    async handler({ id }) {
      if (!store) throw new Error('store 未启用，无法撤销');
      return await store.undoSnapshot(id, { cwd: root });
    },
  });

  // list snapshots
  registry.register({
    name: 'list_snapshots',
    description: '列出可撤销的文件快照。',
    ceiling: CEILING.READ,
    decision: DECISION.ALLOW,
    tags: ['fs', 'read'],
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      if (!store) return { snapshots: [] };
      return { snapshots: await store.listSnapshots() };
    },
  });

  // ---- 长期记忆工具（跨会话事实/结论，落盘持久化）----
  if (longTerm) {
    registry.register({
      name: 'memory_set',
      description: '把一条事实写入长期记忆（跨会话持久化），供后续回合召回。',
      ceiling: CEILING.WRITE,
      decision: writeDecision,
      tags: ['memory', 'write'],
      inputSchema: { type: 'object', properties: { key: { type: 'string' }, value: {}, ns: { type: 'string' } }, required: ['key', 'value'] },
      async handler({ key, value, ns = 'default' }) {
        return { key, value: await longTerm.set(key, value, { ns }) };
      },
    });
    registry.register({
      name: 'memory_get',
      description: '读取长期记忆中的某条事实。',
      ceiling: CEILING.READ,
      decision: DECISION.ALLOW,
      tags: ['memory', 'read'],
      inputSchema: { type: 'object', properties: { key: { type: 'string' }, ns: { type: 'string' }, fallback: {} }, required: ['key'] },
      async handler({ key, ns = 'default', fallback }) {
        return { key, value: await longTerm.get(key, { ns, fallback }) };
      },
    });
    registry.register({
      name: 'memory_list',
      description: '列出长期记忆中的事实键。',
      ceiling: CEILING.READ,
      decision: DECISION.ALLOW,
      tags: ['memory', 'read'],
      inputSchema: { type: 'object', properties: { ns: { type: 'string' } } },
      async handler({ ns } = {}) {
        return { facts: await longTerm.list(ns ? { ns } : {}) };
      },
    });
    registry.register({
      name: 'memory_delete',
      description: '删除长期记忆中的某条事实。',
      ceiling: CEILING.WRITE,
      decision: writeDecision,
      tags: ['memory', 'write'],
      inputSchema: { type: 'object', properties: { key: { type: 'string' }, ns: { type: 'string' } }, required: ['key'] },
      async handler({ key, ns = 'default' }) {
        return { key, deleted: await longTerm.delete(key, { ns }) };
      },
    });
    registry.register({
      name: 'memory_remember',
      description: '把一条结论/经验追加到长期记忆（跨会话）。',
      ceiling: CEILING.WRITE,
      decision: writeDecision,
      tags: ['memory', 'write'],
      inputSchema: { type: 'object', properties: { text: { type: 'string' }, ns: { type: 'string' } }, required: ['text'] },
      async handler({ text, ns = 'default' }) {
        return { count: await longTerm.remember(text, { ns }) };
      },
    });
  }

  return registry;
}
