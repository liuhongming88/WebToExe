// 长期记忆（跨会话）：把事实/结论落盘到 JSON 文件，进程重启或新会话仍可召回。
// 内存态 StateStore 只活在单进程内，这里补上跨会话的结构化记忆——
// 总控 Agent 必须记得"上次确认过什么"，否则每换一个平台接入就要重新交代一遍。

import { DiskStore } from './memory.mjs';

export class LongTermMemory {
  #store;
  #cache = null;

  constructor(filePath) {
    this.#store = new DiskStore(filePath);
  }

  async #load() {
    if (this.#cache) return this.#cache;
    const data = await this.#store.get('ltm', { facts: {}, conclusions: [] });
    this.#cache = (data && typeof data === 'object' && !Array.isArray(data))
      ? data : { facts: {}, conclusions: [] };
    if (!this.#cache.facts || typeof this.#cache.facts !== 'object') this.#cache.facts = {};
    if (!Array.isArray(this.#cache.conclusions)) this.#cache.conclusions = [];
    return this.#cache;
  }

  async #flush() {
    await this.#store.set('ltm', this.#cache);
    await this.#store.flush();
  }

  async set(key, value, { ns = 'default' } = {}) {
    const c = await this.#load();
    if (!c.facts[ns] || typeof c.facts[ns] !== 'object') c.facts[ns] = {};
    c.facts[ns][String(key)] = value;
    await this.#flush();
    return value;
  }

  async get(key, { ns = 'default', fallback } = {}) {
    const c = await this.#load();
    const bag = c.facts[ns];
    if (bag && Object.prototype.hasOwnProperty.call(bag, key)) return bag[key];
    return fallback;
  }

  async delete(key, { ns = 'default' } = {}) {
    const c = await this.#load();
    const bag = c.facts[ns];
    if (!bag || !Object.prototype.hasOwnProperty.call(bag, key)) return false;
    delete bag[key];
    await this.#flush();
    return true;
  }

  async list({ ns } = {}) {
    const c = await this.#load();
    if (ns) return Object.keys(c.facts[ns] || {});
    const out = {};
    for (const n of Object.keys(c.facts)) out[n] = Object.keys(c.facts[n] || {});
    return out;
  }

  async facts({ ns } = {}) {
    const c = await this.#load();
    if (ns) return { ...(c.facts[ns] || {}) };
    const out = {};
    for (const n of Object.keys(c.facts)) out[n] = { ...(c.facts[n] || {}) };
    return out;
  }

  async remember(text, { ns = 'default', meta = null } = {}) {
    const c = await this.#load();
    c.conclusions.push({ text: String(text ?? ''), ns, at: new Date().toISOString(), meta });
    if (c.conclusions.length > 200) c.conclusions = c.conclusions.slice(-200);
    await this.#flush();
    return c.conclusions.length;
  }

  async conclusions({ ns, limit = 20 } = {}) {
    const c = await this.#load();
    let arr = c.conclusions;
    if (ns) arr = arr.filter(x => x.ns === ns);
    return arr.slice(-Math.max(1, Number(limit) || 20));
  }

  async clear({ ns } = {}) {
    const c = await this.#load();
    if (ns) delete c.facts[ns];
    else c.facts = {};
    await this.#flush();
  }

  async close() {
    await this.#store.close();
  }
}

export default { LongTermMemory };