// 事件总线：融合三家的"事件驱动"共性（WorkBuddy host-api 的 143 事件模型）
// 设计要点：
// 1. 事件名用 `<服务>.<动作>` 点分格式，与三家一致（prompt.compose / tool.call / turn.start）
// 2. 处理器错误隔离：一个 listener 抛错不影响其他 listener，也不中断回合
// 3. 未实现事件不崩：emit 未知事件返回 `{ handled: false }`，由调用方降级
// 4. 可观测：保留最近 N 条事件日志，供 trace 与调试

export class EventBus {
  #handlers = new Map();     // event -> Set<fn>
  #anyHandler = null;        // 通配监听（trace 用）
  #log = [];                 // 环形日志
  #logLimit;

  constructor({ logLimit = 500 } = {}) {
    this.#logLimit = logLimit;
  }

  /** 订阅一个事件；返回取消订阅函数 */
  on(event, fn) {
    if (typeof fn !== 'function') throw new TypeError('listener must be a function');
    if (!this.#handlers.has(event)) this.#handlers.set(event, new Set());
    this.#handlers.get(event).add(fn);
    return () => this.off(event, fn);
  }

  /** 只触发一次 */
  once(event, fn) {
    const wrap = (...args) => { this.off(event, wrap); return fn(...args); };
    return this.on(event, wrap);
  }

  off(event, fn) {
    const set = this.#handlers.get(event);
    if (!set) return;
    set.delete(fn);
    if (!set.size) this.#handlers.delete(event);
  }

  /** 通配监听：每个事件都会经过（trace / UI 推送用） */
  onAny(fn) { this.#anyHandler = fn; return () => { this.#anyHandler = null; }; }

  has(event) { return this.#handlers.has(event); }

  /**
   * 触发事件。
   * @returns {{ handled: boolean, results: any[], errors: Error[] }}
   * handled=false 表示没有任何处理器，调用方应走降级路径（不视为失败）。
   */
  async emit(event, payload = undefined, meta = undefined) {
    const entry = { at: Date.now(), event, payload, meta, errors: [] };
    this.#push(entry);

    if (this.#anyHandler) {
      try { this.#anyHandler(event, payload, meta); } catch { /* 通配监听不得影响主流程 */ }
    }

    const set = this.#handlers.get(event);
    if (!set || !set.size) return { handled: false, results: [], errors: [] };

    const results = [];
    const errors = [];
    for (const fn of [...set]) {
      try {
        results.push(await fn(payload, meta));
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        errors.push(e);
        entry.errors.push(`${e.name}: ${e.message}`);
      }
    }
    return { handled: true, results, errors };
  }

  /** 同步触发（不允许异步处理器，用于纯查询类事件） */
  emitSync(event, payload = undefined, meta = undefined) {
    const set = this.#handlers.get(event);
    if (!set || !set.size) return { handled: false, value: undefined };
    const last = [...set].pop();
    return { handled: true, value: last(payload, meta) };
  }

  #push(entry) {
    this.#log.push(entry);
    if (this.#log.length > this.#logLimit) this.#log.shift();
  }

  /** 最近事件日志（浅拷贝，避免外部改动内部状态） */
  log(limit = 50) {
    return this.#log.slice(-limit).map(e => ({
      at: e.at, event: e.event, errors: e.errors,
    }));
  }

  clearLog() { this.#log.length = 0; }

  /** 已订阅的事件名清单 */
  events() { return [...this.#handlers.keys()].sort(); }
}
