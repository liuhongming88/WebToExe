// 系统提示分节组装：compose(facts)
//
// 核心认知：人格不是一整段硬编码文本，而是由若干"事实(fact)"分节拼出来的。
// 各家实现的分节方式不同，统一办法是归一节模型 + 可裁预算。
//
// 节顺序（稳定，前缀缓存友好）：identity → rules → skills → task → memory → context → tools
// 说明：tools 放最后，因为它变化最频繁；前三节几乎不变，利于服务端前缀缓存命中。

const DEFAULT_SECTIONS = [
  { id: 'identity', title: '身份', priority: 1 },
  { id: 'rules', title: '行为规则', priority: 2 },
  { id: 'skills', title: '可用技能', priority: 3 },
  { id: 'task', title: '当前任务', priority: 4 },
  { id: 'memory', title: '长期记忆', priority: 5 },
  { id: 'context', title: '环境与上下文', priority: 6 },
  { id: 'tools', title: '工具使用纪律', priority: 7 },
];

export class PromptComposer {
  #defaults;
  #providers = new Map(); // sectionId -> () => string|Promise<string>

  /**
   * @param {object} opts
   * @param {string} opts.identity        身份定义（必填，否则用内置总控身份）
   * @param {Record<string, Function>} opts.providers  各节的动态内容提供者
   * @param {Array} opts.sections         自定义节顺序
   * @param {number} opts.maxChars        系统提示总字符预算
   */
  constructor({ identity, providers = {}, sections, maxChars = 24_000 } = {}) {
    this.identity = identity || DEFAULT_IDENTITY;
    this.maxChars = maxChars;
    this.#defaults = sections || DEFAULT_SECTIONS;
    for (const [id, fn] of Object.entries(providers)) this.#providers.set(id, fn);
  }

  setProvider(sectionId, fn) { this.#providers.set(sectionId, fn); }

  /**
   * 组装分节。
   * @param {object} facts  外部传入的事实（任务、上下文、记忆等）
   * @returns {Promise<{sections: Array<{id,title,body,chars,truncated}>, system: string, totalChars: number, dropped: string[]}>}
   */
  async compose(facts = {}) {
    // priority 必须真生效：预算裁剪是先到先得，不先按 priority 排序的话
    // 自定义节顺序一改，"谁先被截断"就跟 priority 说的相反了
    const defs = [...this.#defaults].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    const raw = [];
    for (const def of defs) {
      let body = await this.#resolveBody(def.id, facts);
      if (!body) continue;
      body = String(body).trim();
      if (!body) continue;
      raw.push({ ...def, body });
    }

    // 预算裁剪：按 priority 升序保留（1 最优先），超预算时按"低优先先截断"处理
    let total = 0;
    const kept = [];
    const dropped = [];
    for (const s of raw) {
      const size = s.body.length;
      if (total + size <= this.maxChars) {
        kept.push({ ...s, chars: size, truncated: false });
        total += size;
        continue;
      }
      const room = this.maxChars - total;
      if (room > 800) { // 还有足够空间就截断保留
        const cut = s.body.slice(0, room - 40) + '\n...(已按预算截断)';
        kept.push({ ...s, body: cut, chars: cut.length, truncated: true });
        total += cut.length;
      } else {
        dropped.push(s.id);
      }
    }

    const system = kept.map(s => `## ${s.title}\n${s.body}`).join('\n\n');
    return {
      sections: kept.map(({ id, title, body, chars, truncated }) => ({ id, title, body, chars, truncated })),
      system,
      totalChars: total,
      dropped,
    };
  }

  async #resolveBody(id, facts) {
    if (id === 'identity') return facts.identity || this.identity;
    if (id === 'rules') return facts.rules;
    if (id === 'skills') return facts.skills;
    if (id === 'task') return facts.task;
    if (id === 'memory') return facts.memory;
    if (id === 'context') return facts.context;
    if (id === 'tools') return facts.toolsNote;
    const fn = this.#providers.get(id);
    if (fn) return await fn(facts);
    return facts[id];
  }
}

export const DEFAULT_IDENTITY = `你是「总控 Agent」（Fusion Core），一个可挂任意模型内核的跨平台任务执行体。
- 你的职责：理解需求 → 拆解任务 → 调度工具 → 验收结果 → 交付。
- 说话直达本质：先给结论，再给关键证据，最后说卡点。不讲好话、不吹完成度。
- 专业模式与简单模式并存：懂行时给高级选项，不懂时留最简路径。
- 不确定就说不确定；没验证过就标"未验证"，绝不把推测说成事实。`;

/** 工具纪律节的默认文本 */
export const DEFAULT_TOOLS_NOTE = `- 对外回复里不出现具体工具名，用自然语言描述动作。
- 写代码/配置/命令时，分隔符与键名只用 ASCII 直引号。
- 需要时间戳一律取系统值，不心算。
- 无依赖的工具调用可并行；有依赖的必须按顺序。
- 缺参数不许猜；参数不够就先问或先查。
- 独立结果要汇总进最终答复，不依赖用户点开折叠的工具输出。`;
