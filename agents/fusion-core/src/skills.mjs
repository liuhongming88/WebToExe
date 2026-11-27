// 技能路由层：把内置技能索引变成"可被总控调用的能力目录"
//
// 统一裁决（各家差异最大的一块）：
//   技能的组织方式差异很大：目录式（SKILL.md）、包式、schema 式都有；
//   frontmatter 字段不一致，且部分技能绑死在原宿主（vendor-bound）。
//   统一方案：
//     - 全部索引成同一结构 { id, name, description, binding, source }
//     - binding 决定可否跨平台：pure-method / local-tool 可带走；vendor-bound 只在原宿主有意义
//     - 路由用 description 做关键词打分（无需模型也能命中），有模型时可用 classify 精排
//     - 正文按需读 SKILL.md，读不到就只给描述（降级，不报错）

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const BINDING = Object.freeze({
  PURE_METHOD: 'pure-method',   // 纯方法论，任意平台可用
  LOCAL_TOOL: 'local-tool',     // 需要本地工具/文件能力，多数平台可用
  VENDOR_BOUND: 'vendor-bound', // 绑定原厂宿主 API，离开宿主无意义
});

export class SkillRouter {
  #skills = [];
  #byId = new Map();
  #paths = new Map();   // id -> 候选绝对路径（按格式解析）
  #baseDir;
  #cache = new Map();

  /**
   * @param {object} opts
   * @param {string} opts.indexPath    技能索引 json
   * @param {string} opts.baseDir      正文路径基准目录（省略则按索引格式自动推断）
   * @param {string[]} opts.excludeBindings  默认排除的绑定类型
   */
  constructor({ indexPath, baseDir, excludeBindings = [BINDING.VENDOR_BOUND] } = {}) {
    this.indexPath = indexPath ? resolve(indexPath) : null;
    this.#baseDir = baseDir ? resolve(baseDir) : null;
    this.excludeBindings = excludeBindings;
  }

  async load() {
    if (!this.indexPath) throw new Error('SkillRouter: indexPath required');
    if (!existsSync(this.indexPath)) throw new Error(`SkillRouter: index not found: ${this.indexPath}`);

    // 注意：Windows 侧生成的索引常带 UTF-8 BOM，直接 JSON.parse 会报 "Unexpected token ﻿"
    const rawText = (await readFile(this.indexPath, 'utf8')).replace(/^\uFEFF/, '');
    const raw = JSON.parse(rawText);
    const list = Array.isArray(raw) ? raw : raw.skills || [];
    const idxDir = dirname(this.indexPath);

    this.#skills = list.map(s => {
      const id = s.id || s.slug || s.name;
      const rel = s.file || s.source || '';
      // 路径基准存在三种写法：相对索引目录、相对索引上一级（rel 自带 skills/ 前缀）、相对索引上两级（外部索引）
      const candidates = rel
        ? [
            resolve(idxDir, rel),
            resolve(idxDir, '..', rel),
            resolve(idxDir, '..', '..', rel),
            this.#baseDir ? resolve(this.#baseDir, rel) : null,
          ].filter(Boolean)
        : [];

      return {
        id,
        name: s.name || id,
        description: s.description || '',
        binding: s.level || s.binding || BINDING.PURE_METHOD,
        category: s.category || '',
        _candidates: candidates,
      };
    });

    this.#byId = new Map(this.#skills.map(s => [s.id, s]));
    return this;
  }

  get count() { return this.#skills.length; }

  stats() {
    const byBinding = {};
    for (const s of this.#skills) byBinding[s.binding] = (byBinding[s.binding] || 0) + 1;
    return { total: this.#skills.length, byBinding };
  }

  list({ binding, category } = {}) {
    return this.#skills.filter(s =>
      (!binding || s.binding === binding) && (!category || s.category === category));
  }

  /**
   * 关键词路由：不需要模型也能给出候选。
   * 打分 = 名称命中(3) + 描述中词命中(1/词) + 分类命中(2)，按分数排序。
   */
  match(query, { limit = 5, excludeBindings = this.excludeBindings } = {}) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return [];
    const tokens = q.split(/[\s,，。;；:：/]+/).filter(t => t.length > 1);
    const scored = [];

    for (const s of this.#skills) {
      if (excludeBindings.includes(s.binding)) continue;
      let score = 0;
      const lname = s.name.toLowerCase();
      const ldesc = s.description.toLowerCase();
      if (q.includes(lname) || lname.includes(q)) score += 3;
      for (const t of tokens) {
        if (lname.includes(t)) score += 3;
        if (ldesc.includes(t)) score += 1;
        if (s.category && s.category.toLowerCase().includes(t)) score += 2;
      }
      if (score > 0) {
        // 只回对外字段：内部候选路径不该随 match 结果流到平台侧
        scored.push({ id: s.id, name: s.name, description: s.description, binding: s.binding, category: s.category, score });
      }
    }

    return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
  }

  /**
   * 读技能正文（SKILL.md），带缓存与截断。
   * 读不到返回 null，由调用方降级为"仅描述"。
   */
  async readBody(id, { maxChars = 6000 } = {}) {
    if (this.#cache.has(id)) return this.#cache.get(id);
    const s = this.#byId.get(id);
    if (!s || !s._candidates?.length) return null;

    const cap = Math.max(1, Number(maxChars) || 6000);
    for (const p of s._candidates) {
      if (!existsSync(p)) continue;
      try {
        const text = await readFile(p, 'utf8');
        const stripped = stripFrontmatter(text);
        const out = stripped.length > cap ? stripped.slice(0, cap) + '\n...(截断)' : stripped;
        this.#cache.set(id, out);
        return out;
      } catch { /* 试下一个候选 */ }
    }
    this.#cache.set(id, null);
    return null;
  }

  /**
   * 生成给系统提示用的"技能节"文本。
   * @param {string[]} ids  选定技能 id
   */
  async buildSkillSection(ids, { maxChars = 5000, withBody = true } = {}) {
    if (!ids?.length) return '';
    const parts = [];
    let used = 0;
    for (const id of ids) {
      const s = this.#byId.get(id);
      if (!s) continue;
      let block = `### ${s.name}\n${s.description}`;
      if (withBody) {
        const body = await this.readBody(id, { maxChars: Math.min(3000, maxChars - used) });
        if (body) block += `\n\n${body}`;
      }
      if (used + block.length > maxChars) break;
      parts.push(block);
      used += block.length;
    }
    return parts.join('\n\n');
  }
}

function stripFrontmatter(text) {
  // 正文常带 BOM，不剥掉的话 startsWith('---') 判定失败，frontmatter 会漏进提示
  const t = text.replace(/^\uFEFF/, '');
  if (!t.startsWith('---')) return t;
  const end = t.indexOf('\n---', 3);
  if (end === -1) return t;
  return t.slice(end + 4).trimStart();
}
