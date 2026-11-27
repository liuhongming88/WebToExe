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

  constructor({ onAsk, allow = [], deny = [], auditLimit = 300 } = {}) {
    this.#onAsk = onAsk;                 // 不提供则 ask 视为 deny（安全默认）
    for (const a of allow) this.#allow.add(a);
    for (const d of deny) this.#deny.add(d);
    this.#auditLimit = auditLimit;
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
    try {
      const value = await tool.handler(input, ctx);
      this.#record({ name, input, decision: verdict.decision, ok: true, ms: Date.now() - startedAt });
      return { ok: true, value, decision: verdict.decision };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#record({ name, input, decision: verdict.decision, ok: false, error: msg, ms: Date.now() - startedAt });
      return { ok: false, error: msg, decision: verdict.decision };
    }
  }

  /** 给模型用的 tools 定义（OpenAI 格式） */
  toModelTools(opts) {
    return this.list(opts).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }

  audit(limit = 30) { return this.#audit.slice(-limit); }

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

import { readdir, stat, readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, dirname, sep } from 'node:path';

/**
 * 把用户/模型给的路径解析为工作区内的绝对路径；越界一律抛错。
 *
 * 为什么不能只判断 `rel.startsWith('..')`（真实踩过的洞）：
 *   Windows 下跨盘符时 path.relative('E:\\a', 'C:\\b') 返回的是 **绝对路径** 'C:\\b'，
 *   不以 '..' 开头，于是检查放行，模型就能读到 C 盘任意文件。
 * 正确判定：rel 为空（自身）或 不以 '..' 开头 且 **不是绝对路径**，才算在内。
 */
function resolveInside(root, inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw new Error('path 不能为空');
  const raw = inputPath.trim();

  // UNC / 设备路径一律拒绝
  if (/^[\\/]{2}/.test(raw) || raw.startsWith('\\\\?\\')) {
    throw new Error(`路径越界，禁止 UNC/设备路径: ${raw}`);
  }

  const rootAbs = resolve(root);
  const target = isAbsolute(raw) ? resolve(raw) : resolve(rootAbs, raw);
  const rel = relative(rootAbs, target);

  if (rel === '') return target;
  if (rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/)[0] === '..') {
    throw new Error(`路径越界，仅允许工作区内访问: ${target}`);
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

export function registerBuiltinTools(registry, { fsRoot, workspace } = {}) {
  const root = resolve(fsRoot || workspace || process.cwd());

  registry.register({
    name: 'fs_list',
    description: '列出目录下的文件与子目录（只读）。默认只列一层；要看子目录，要么把 dir 指到子目录，要么把 depth 设成 2 及以上做递归。',
    ceiling: CEILING.READ,
    decision: DECISION.ALLOW,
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
    async handler({ dir = '.', depth = 1, maxItems = 1200 }) {
      const abs = resolveInside(root, dir);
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
    decision: DECISION.ALLOW,
    tags: ['fs', 'read'],
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
    async handler({ path, maxChars = 20_000 }) {
      const cap = Math.max(1, Math.min(Number(maxChars) || 20_000, 200_000));
      const abs = resolveInside(root, path);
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

  registry.register({
    name: 'fs_write',
    description: '写入文本文件（覆盖）。写操作默认需要确认。',
    ceiling: CEILING.WRITE,
    decision: DECISION.ASK,
    tags: ['fs', 'write'],
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    async handler({ path, content }) {
      if (typeof content !== 'string') throw new Error('content 必须是字符串');
      const abs = resolveInside(root, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, 'utf8');
      return { path: abs, bytes: Buffer.byteLength(content, 'utf8') };
    },
  });

  return registry;
}
