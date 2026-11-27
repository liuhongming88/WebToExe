// 记忆层：state（内存态）+ store（持久 KV）
//
// 融合裁决：
//   常见实现往往只有"会话内记忆"，没有跨会话结构化记忆。这里补上——
//   因为"总控 Agent"必须能记住"上次干到哪、什么口径已经确认过"，
//   否则每换一个平台接入就要重新交代一遍。

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 内存状态：一次进程生命周期内有效，支持命名空间隔离 */
export class StateStore {
  #ns = new Map(); // namespace -> Map

  get(key, { ns = 'default', fallback } = {}) {
    return this.#ns.get(ns)?.get(key) ?? fallback;
  }
  set(key, value, { ns = 'default' } = {}) {
    if (!this.#ns.has(ns)) this.#ns.set(ns, new Map());
    this.#ns.get(ns).set(key, value);
    return value;
  }
  delete(key, { ns = 'default' } = {}) { return this.#ns.get(ns)?.delete(key) ?? false; }
  keys({ ns = 'default' } = {}) { return [...(this.#ns.get(ns)?.keys() ?? [])]; }
  clear({ ns } = {}) { if (ns) this.#ns.delete(ns); else this.#ns.clear(); }
  snapshot({ ns = 'default' } = {}) { return Object.fromEntries(this.#ns.get(ns) ?? []); }
}

/** 持久 KV：JSON 文件落盘，写操作走临时文件 + rename，避免半写坏文件 */
export class DiskStore {
  #file;
  #data = null;
  #loading = null;
  #dirty = false;
  #flushing = false;
  #pending = false;
  #flushTimer = null;

  constructor(filePath) { this.#file = filePath; }

  /**
   * 并发安全：同时进来的多个 load 只读一次盘。
   * 否则两个 load 各自赋值 #data，后完成的会把先完成那边已写入的数据顶掉。
   */
  async load() {
    if (this.#data) return this.#data;
    if (this.#loading) return this.#loading;
    this.#loading = (async () => {
      let data = {};
      try {
        const raw = await readFile(this.#file, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
      } catch { /* 文件不存在或损坏：从空 KV 开始，不阻断启动 */ }
      this.#data = data;
      this.#loading = null;
      return data;
    })();
    return this.#loading;
  }

  async get(key, fallback) { const d = await this.load(); return key in d ? d[key] : fallback; }
  async set(key, value) { const d = await this.load(); d[key] = value; this.#scheduleFlush(); return value; }
  async delete(key) { const d = await this.load(); const had = key in d; delete d[key]; this.#scheduleFlush(); return had; }
  async keys() { return Object.keys(await this.load()); }

  /**
   * 落盘。
   * 关键点：
   *   1. 只有写成功才清脏标 —— 先清后写一旦写失败，数据永不再落盘，静默丢失。
   *   2. 同一实例不并发写同一临时文件；写期间又有新数据则排一次补写。
   */
  async flush() {
    if (!this.#data) return;
    if (this.#flushing) { this.#pending = true; return; }
    this.#flushing = true;
    let ok = false;
    try {
      await mkdir(dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(this.#data, null, 2), 'utf8');
      await rename(tmp, this.#file);
      ok = true;
    } finally {
      this.#flushing = false;
      if (ok) {
        this.#dirty = false;
        if (this.#pending) { this.#pending = false; this.#scheduleFlush(); }
      }
      // 失败：保留 #dirty，下次 set/定时器会再试，不丢数据也不无限重试
    }
  }

  #scheduleFlush() {
    this.#dirty = true;
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => { this.flush().catch(() => {}); }, 200);
    if (typeof this.#flushTimer.unref === 'function') this.#flushTimer.unref();
  }

  /**
   * 关闭：停掉定时器并把残余写盘。
   * 少了它，进程退出的瞬间定时器可能正在写临时文件，目录/文件句柄会被占住。
   */
  async close() {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null; }
    await this.flush();
  }
}

/**
 * 会话记忆：单会话的消息队列 + 用量账 + 压缩。
 * 压缩策略（无模型可用时降级）：
 *   - 保留 system 与最近 N 轮
 *   - 中间部分折叠成一条摘要消息（有提供 summarizer 就真摘要，没有就截断标注）
 */
export class SessionMemory {
  #messages = [];
  #usage = { input: 0, output: 0, turns: 0 };
  #meta;
  #summarizer;

  constructor({ meta = {}, summarizer = null } = {}) {
    this.#meta = meta;
    this.#summarizer = summarizer;
  }

  /**
   * 注入真摘要函数。不接的话压缩退化为"折叠 N 条"的标注，入口层应在启动时接上。
   */
  setSummarizer(fn) {
    this.#summarizer = typeof fn === 'function' ? fn : null;
    return this;
  }

  get meta() { return this.#meta; }
  get messages() { return this.#messages; }
  get usage() { return { ...this.#usage }; }

  add(message) {
    if (!message?.role) throw new Error('message.role is required');
    this.#messages.push(message);
    return this;
  }

  addUser(content) { return this.add({ role: 'user', content }); }
  addAssistant(content) { return this.add({ role: 'assistant', content }); }
  /** 工具结果用标准 OpenAI tool 角色回灌，兼容主流 provider */
  addTool(name, result, { callId } = {}) {
    const content = stringifyResult(result);
    if (callId) return this.add({ role: 'tool', tool_call_id: callId, content: `${content}` });
    // 无 callId 时退化为 user 消息（部分轻量后端不支持 tool 角色）
    return this.add({ role: 'user', content: `[工具结果 ${name}]\n${content}` });
  }

  account(usage) {
    if (!usage) return;
    this.#usage.input += usage.input || 0;
    this.#usage.output += usage.output || 0;
    this.#usage.turns += 1;
  }

  /** transcript 供 model.fork 前缀复用（保留 tool_calls / tool_call_id 等字段） */
  transcript() { return this.#messages.map(m => ({ ...m })); }

  /**
   * 压缩上下文。keepRecent = 保留最近多少条消息。
   * @returns {{before:number, after:number, summarized:boolean}}
   */
  async compact({ keepRecent = 8, maxChars = 80_000 } = {}) {
    const keep = Math.max(0, Number(keepRecent) || 0);
    const total = this.#messages.reduce((n, m) => n + textOf(m).length, 0);
    if (keep > 0 && this.#messages.length <= keep && total <= maxChars) {
      return { before: this.#messages.length, after: this.#messages.length, summarized: false };
    }

    // keep=0 表示"清空上下文"：slice(-0) 会返回整个数组，必须显式给空尾段
    const tail = keep > 0 ? this.#messages.slice(-keep) : [];
    const head = this.#messages.slice(0, Math.max(0, this.#messages.length - tail.length));
    const headText = head.map(m => `${m.role}: ${textOf(m).slice(0, 2000)}`).join('\n');

    let summary;
    if (typeof this.#summarizer === 'function') {
      summary = await this.#summarizer(headText);
    } else {
      summary = `[上下文已压缩：折叠了 ${head.length} 条早期消息]`;
    }

    this.#messages = [
      { role: 'user', content: `[早期对话摘要]\n${summary}` },
      ...tail,
    ];
    return { before: head.length + tail.length, after: this.#messages.length, summarized: true };
  }
}

/** 安全取消息文本：content 可能是字符串、数组（多模态）或对象，一律压成可计长/可拼接的字符串 */
function textOf(message) {
  const c = message?.content;
  if (c == null) return '';
  if (typeof c === 'string') return c;
  try { return JSON.stringify(c); } catch { return String(c); }
}

function stringifyResult(result) {
  if (result == null) return 'null';
  if (typeof result === 'string') return result;
  try {
    const s = JSON.stringify(result);
    return s.length > 8000 ? s.slice(0, 8000) + '...(截断)' : s;
  } catch { return String(result); }
}

/** 组装默认记忆目录：<dataDir>/store.json */
export function createStore(dataDir) {
  return new DiskStore(join(dataDir, 'store.json'));
}
