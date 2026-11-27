// 子代理层：子代理接口的 register / spawn / list
//
// 设计要点：
//   运行期子代理是内核的独立器官：模型看到的 Agent 工具，与内核的 agent.spawn 是同一个调用。
//   这里实现进程内子会话（不是跨进程）：子代理共享内核与工具表，但有自己的记忆与提示。
//   好处：任意平台接入时，总控可以按需"分兵"，而不必把任务全塞进一条上下文。
//
//   递归护栏必须放在 spawn 这个唯一入口上：spawner 是可替换的，
//   护栏若挂在某个具体 spawner 实现里，换个 spawner 就等于把护栏拆了。

import { AsyncLocalStorage } from 'node:async_hooks';

/** 记录调用链上的子代理深度；嵌套 spawn 时才拿得到真实层级 */
const spawnCtx = new AsyncLocalStorage();

export class AgentRegistry {
  #types = new Map();   // 类型定义 name -> spec
  #live = new Map();    // 活跃实例 id -> record
  #spawner;             // 由 kernel 注入：(spec, task) => Promise<result>
  #maxDepth;

  constructor({ spawner, maxDepth = 2 } = {}) {
    this.#spawner = spawner;
    this.#maxDepth = maxDepth;
  }

  setSpawner(fn) { this.#spawner = fn; }

  /**
   * 注册一种子代理类型。
   * @param {object} spec
   * @param {string} spec.name           类型名，如 'code-reviewer'
   * @param {string} spec.description    何时该用它（模型据此决定要不要分兵）
   * @param {string} spec.identity       子代理的身份/系统提示（可含 {task} 占位）
   * @param {string[]} spec.tools        允许使用的工具名（缺省继承全部）
   * @param {string[]} spec.skills       预挂技能 id
   */
  register(spec) {
    if (!spec?.name) throw new Error('agent.name is required');
    this.#types.set(spec.name, {
      name: spec.name,
      description: spec.description || '',
      identity: spec.identity || `你是子代理「${spec.name}」。` ,
      tools: spec.tools || null,
      skills: spec.skills || [],
    });
    return this;
  }

  unregister(name) { return this.#types.delete(name); }

  list() {
    return [...this.#types.values()].map(t => ({ name: t.name, description: t.description, tools: t.tools, skills: t.skills }));
  }

  live() {
    return [...this.#live.values()].map(r => ({ id: r.id, type: r.type, state: r.state, startedAt: r.startedAt, ms: Date.now() - r.startedAt }));
  }

  /**
   * 启动一个子代理跑任务，等它跑完拿结果。
   * @param {string} name 类型名
   * @param {string} task 交给它的任务描述
   * @param {object} opts { depth, parentId }
   */
  async spawn(name, task, { depth = null, parentId = null } = {}) {
    const type = this.#types.get(name);
    if (!type) throw new Error(`未注册的子代理类型: ${name}`);
    if (typeof this.#spawner !== 'function') throw new Error('agent spawner 未注入');

    // 真实深度 = 调用链上的深度 +1；显式传参只做覆盖，不作为默认
    const realDepth = depth ?? ((spawnCtx.getStore()?.depth ?? 0) + 1);
    if (realDepth > this.#maxDepth) throw new Error(`子代理递归超过上限 ${this.#maxDepth}`);

    const id = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const rec = { id, type: name, state: 'running', startedAt: Date.now(), parentId };
    this.#live.set(id, rec);

    try {
      const result = await spawnCtx.run({ depth: realDepth }, () =>
        this.#spawner({ ...type, id, parentId, depth: realDepth }, task, { depth: realDepth }));
      rec.state = 'done';
      rec.result = result;
      return { id, ok: true, result };
    } catch (err) {
      rec.state = 'failed';
      rec.error = err instanceof Error ? err.message : String(err);
      return { id, ok: false, error: rec.error };
    } finally {
      rec.endedAt = Date.now();
      // 保持一段时间的可见性后清理，避免无限增长
      const t = setTimeout(() => this.#live.delete(id), 5 * 60 * 1000);
      t.unref?.();
    }
  }
}

/** 内置子代理类型：最小可用的一套（工程向） */
export const BUILTIN_AGENT_TYPES = [
  {
    name: 'explorer',
    description: '只读探查：定位文件、梳理结构、回答问题所需的事实。不修改任何东西。',
    identity: '你是只读探查子代理。只查不改，输出事实与文件路径，禁止写入。',
    tools: ['fs_list', 'fs_read'],
  },
  {
    name: 'reviewer',
    description: '审阅产出：检查代码/文档/方案的缺陷与风险，给出可执行的修改点。',
    identity: '你是审阅子代理。只找真问题，指出位置与原因，不给空泛评价。',
    tools: ['fs_list', 'fs_read'],
  },
  {
    name: 'writer',
    description: '落地产出：把已确认的内容写成文件或文档。',
    identity: '你是写作子代理。按已确认的口径写，不擅自改需求。',
    tools: ['fs_list', 'fs_read', 'fs_write'],
  },
];
