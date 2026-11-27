// 记忆层：对齐 WorkBuddy 的 state（内存态）+ store（持久 KV）
//
// 融合裁决：
//   三家都只有"会话内记忆"，没有跨会话结构化记忆。这里补上——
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
  #dirty = false;
  #flushTimer = null;

  constructor(filePath) { this.#file = filePath; }

  async load() {
    if (this.#data) return this.#data;
    try {
      const raw = await readFile(this.#file, 'utf8');
      this.#data = JSON.parse(raw);
    } catch {
      this.#data = {};
    }
    return this.#data;
  }

  async get(key, fallback) { const d = await this.load(); return key in d ? d[key] : fallback; }
  async set(key, value) { const d = await this.load(); d[key] = value; this.#scheduleFlush(); return value; }
  async delete(key) { const d = await this.load(); const had = key in d; delete d[key]; this.#scheduleFlush(); return had; }
  async keys() { return Object.keys(await this.load()); }

  async flush() {
    if (!this.#dirty || !this.#data) return;
    this.#dirty = false;
    await mkdir(dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.#data, null, 2), 'utf8');
    await rename(tmp, this.#file);
  }

  #scheduleFlush() {
    this.#dirty = true;
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => { this.flush().catch(() => {}); }, 200);
    if (typeof this.#flushTimer.unref === 'function') this.#flushTimer.unref();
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
    const total = this.#messages.reduce((n, m) => n + String(m.content || '').length, 0);
    if (this.#messages.length <= keepRecent && total <= maxChars) {
      return { before: this.#messages.length, after: this.#messages.length, summarized: false };
    }

    const head = this.#messages.slice(0, Math.max(0, this.#messages.length - keepRecent));
    const tail = this.#messages.slice(-keepRecent);
    const headText = head.map(m => `${m.role}: ${String(m.content || '').slice(0, 2000)}`).join('\n');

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
