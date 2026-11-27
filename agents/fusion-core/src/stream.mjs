// 消息游标：让同一场对话在多端之间不断线
//
// 为什么需要它：
//   会话不总是一条直连。手机、桌面、网页、别的进程可能同时在看同一场对话的推进，
//   而推送会丢、会重复、会乱序。只要丢了包，用户看到的就是"它答了一半"。
//
// 这里只用一条规则解决：**每条消息带一个单调递增的序号，客户端只认序号。**
//   · 序号 <= 已消费的   → 重复，丢掉
//   · 序号 == 已消费+1   → 就要它，消费，并顺带把暂存的连续段吐出来
//   · 序号 >  已消费+1   → 中间有洞，先存着，别擅自跳过去（跳过去就会答非所问）
// 有洞就去补：按 begin_seq 往后翻页拉取，翻页必须真的往前走，不前进就报错而不是死循环。

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toBig(v, name) {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new TypeError(`${name} 必须是非负整数`);
    return v;
  }
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0) throw new TypeError(`${name} 必须是非负整数`);
    return BigInt(v);
  }
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return BigInt(v.trim());
  throw new TypeError(`${name} 必须是非负整数`);
}

function fromBig(v) {
  if (v === undefined || v === null) return null;
  return v <= MAX_SAFE ? Number(v) : v.toString();
}

export const INGEST = Object.freeze({
  NEW: 'new',
  BUFFERED: 'buffered',
  DUPLICATE: 'duplicate',
});

export class MessageCursor {
  #last = new Map();      // agentId -> BigInt（已消费的最大 seq）
  #staged = new Map();    // agentId -> Map<BigInt, payload>
  #persist;
  #stats = { accepted: 0, buffered: 0, duplicate: 0, backfillPages: 0, backfillItems: 0 };

  /**
   * @param {object} opts
   * @param {{load?:Function, save?:Function}} opts.persist 可选持久化（多端共享游标时要）
   */
  constructor({ persist } = {}) {
    this.#persist = persist && typeof persist === 'object' ? persist : null;
  }

  /** 已消费到哪一条 */
  lastSeq(agentId) { return fromBig(this.#last.get(String(agentId))); }

  /** 是否还有没接上的洞 */
  hasGap(agentId) {
    const id = String(agentId);
    const last = this.#last.get(id);
    if (last === undefined) return false;
    for (const seq of (this.#staged.get(id) || new Map()).keys()) if (seq > last) return true;
    return false;
  }

  /** 暂存了多少条（洞里的） */
  stagedCount(agentId) {
    const m = this.#staged.get(String(agentId));
    return m ? m.size : 0;
  }

  /**
   * 收一条消息。
   * @returns {{status:string, reason?:string, seq:any, emitted?:Array<{seq:any,payload:any}>}}
   */
  ingest({ agentId, seq, payload } = {}) {
    const id = String(agentId ?? '');
    if (!id) throw new TypeError('agentId 不能为空');
    const s = toBig(seq, 'seq');
    const last = this.#last.get(id);

    // 第一次见到这条流：把起点之前当作已消费，避免一上来就判"有洞"
    if (last === undefined) {
      this.#last.set(id, s - 1n);
      return this.#accept(id, s, payload);
    }

    if (s <= last) {
      this.#stats.duplicate++;
      return { status: INGEST.DUPLICATE, reason: 'already_emitted', seq: fromBig(s) };
    }

    const staged = this.#staged.get(id);
    if (staged && staged.has(s)) {
      this.#stats.duplicate++;
      return { status: INGEST.DUPLICATE, reason: 'same_batch_seq', seq: fromBig(s) };
    }

    if (s === last + 1n) return this.#accept(id, s, payload);

    // s > last + 1：中间有洞，先存着，不跳过去
    if (!staged) this.#staged.set(id, new Map());
    this.#staged.get(id).set(s, payload);
    this.#stats.buffered++;
    return { status: INGEST.BUFFERED, reason: 'gap', seq: fromBig(s), missingFrom: fromBig(last + 1n), missingTo: fromBig(s - 1n) };
  }

  /** 整批收（推送常常一批一批来） */
  batch({ agentId, items = [] } = {}) {
    const out = { new: 0, buffered: 0, duplicate: 0, emitted: 0 };
    for (const it of items) {
      const r = this.ingest({ agentId, seq: it.seq, payload: it.payload });
      out[r.status] = (out[r.status] || 0) + 1;
      if (r.emitted) out.emitted += r.emitted.length;
    }
    return out;
  }

  /** 把连续的暂存段吐出来（只有能接上才吐） */
  drain(agentId) {
    const id = String(agentId);
    const staged = this.#staged.get(id);
    if (!staged || !staged.size) return [];
    const out = [];
    let last = this.#last.get(id);
    let next = staged.get(last + 1n);
    while (next !== undefined) {
      staged.delete(last + 1n);
      this.#last.set(id, last + 1n);
      out.push({ seq: fromBig(last + 1n), payload: next });
      last = last + 1n;
      next = staged.get(last + 1n);
    }
    if (!staged.size) this.#staged.delete(id);
    return out;
  }

  /**
   * 补洞：从已消费的后一条开始往后翻页拉。
   *
   * fetchPage({agentId, agentType, beginSeq, limit}) 由宿主实现，返回：
   *   { items: [{seq, payload}], hasMore: boolean, nextSeq: number|string }
   * 宿主返回的 hasMore 为真但 nextSeq 没往前走，视为上游故障，抛错而不是空转到天荒地老。
   */
  async backfill({ fetchPage, agentId, agentType = undefined, limit = 100, maxRetry = 3, maxPages = 50 } = {}) {
    if (typeof fetchPage !== 'function') throw new TypeError('fetchPage 必须是函数');
    const id = String(agentId ?? '');
    if (!id) throw new TypeError('agentId 不能为空');

    if (this.#last.get(id) === undefined) this.#last.set(id, 0n);
    let begin = this.#last.get(id) + 1n;

    let pages = 0;
    const accepted = [];
    while (pages < maxPages) {
      const pageLimit = Math.max(1, Math.min(Number(limit) || 100, 1000));
      let res;
      let attempt = 0;
      for (;;) {
        try {
          res = await fetchPage({ agentId: id, agentType, beginSeq: fromBig(begin), limit: pageLimit });
          break;
        } catch (err) {
          attempt++;
          if (attempt >= maxRetry) throw new Error(`补页失败（重试 ${attempt} 次）：${err?.message || err}`);
        }
      }

      const items = Array.isArray(res?.items) ? res.items : [];
      for (const it of items) {
        const r = this.ingest({ agentId: id, seq: it.seq, payload: it.payload });
        if (r.status === INGEST.NEW && r.emitted) accepted.push(...r.emitted);
      }
      this.#stats.backfillPages++;
      this.#stats.backfillItems += items.length;

      if (!res?.hasMore) break;

      const nextSeq = res.nextSeq;
      if (nextSeq === undefined || nextSeq === null) throw new Error('补页非前进：hasMore 为真但没给 nextSeq');
      const nextBig = toBig(nextSeq, 'nextSeq');
      if (nextBig <= begin) throw new Error(`补页非前进：nextSeq=${fromBig(nextBig)} 未超过 begin=${fromBig(begin)}`);
      begin = nextBig;
      pages++;
    }
    if (this.#persist?.save) await this.#persist.save(this.snapshot());
    return { pages: pages + 1, items: accepted.length, lastSeq: this.lastSeq(id), gapLeft: this.hasGap(id) };
  }

  /** 游标快照（可写盘 / 传给另一端的客户端） */
  snapshot() {
    const out = {};
    for (const [id, v] of this.#last) out[id] = fromBig(v);
    return out;
  }

  /** 用快照注水（换设备、重启后接着来） */
  restore(state) {
    if (!state || typeof state !== 'object') return this;
    for (const [id, v] of Object.entries(state)) {
      if (v === undefined || v === null) continue;
      try { this.#last.set(String(id), toBig(v, 'snapshot.seq')); } catch { /* 坏数据跳过，不阻塞启动 */ }
    }
    return this;
  }

  /** 丢一条流（会话结束） */
  clear(agentId) {
    const id = String(agentId);
    this.#last.delete(id);
    this.#staged.delete(id);
  }

  stats() { return { ...this.#stats, streams: this.#last.size, stagedStreams: this.#staged.size }; }

  #accept(id, seq, payload) {
    this.#last.set(id, seq);
    this.#stats.accepted++;
    const emitted = [{ seq: fromBig(seq), payload }];
    // 接上之后，把后面已经暂存的连续段一并吐出来
    for (const it of this.drain(id)) emitted.push(it);
    return { status: INGEST.NEW, seq: fromBig(seq), emitted };
  }
}
