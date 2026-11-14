// ============================================================
// 军火库 · awesome-selfhosted 条目解析器（第三战役 V8.0 军火库）
//
// 冻结状态（裁决二）：只做「解析逻辑」，不跑同步、不建数据库。
// 供后续同步脚本 / Rust 查询层复用；纯函数、零依赖、零网络。
//
// 数据源（ground truth，实测 2026-11-14）：
//   awesome-selfhosted/awesome-selfhosted-data → software/<name>.yml
//   真实条目示例（software/0-a.d..yml）：
//     name: 0 A.D.
//     website_url: https://play0ad.com/
//     description: Cross-platform real-time strategy game of ancient warfare.
//     licenses: [MIT, GPL-2.0, Zlib]
//     platforms: [C++, C, deb]
//     tags: [Games]              ← 即 category
//     source_code_url: https://gitea.wildfiregames.com/0ad/0ad
//
// 字段映射（→ 平台 armory 表）：
//   name        ← name
//   description ← description
//   category    ← tags[]（多标签逗号拼接）
//   source_url  ← source_code_url（兜底 website_url）
//   license     ← licenses[]（多许可逗号拼接）
//   tech_stack  ← platforms[]（多平台逗号拼接）
// ============================================================

"use strict";

/**
 * 极简 YAML 子集解析器：仅覆盖软件/*.yml 的扁平格式——
 *   - `key: value`（标量）
 *   - `key:` 后跟 `  - item` 列表（缩进 2 空格 + `- `）
 *   - `#` 注释、空行、末尾空白
 * 不支持嵌套对象/锚点/多行块（本数据源不需要）。
 * @param {string} text YAML 文本
 * @returns {Object} { key: string|string[] }
 */
function parseFlatYaml(text) {
  const out = {};
  const lines = String(text || "").split(/\r?\n/);
  let curKey = null;
  let pendingList = false; // 当前 key 空值，可能是列表（待 - item 确认）
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\r$/, "");
    // 注释 / 空行
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // 列表项：`  - item`（缩进 ≥2 且以 `- ` 开头）
    const listMatch = line.match(/^(\s+)-\s+(.*)$/);
    if (listMatch && curKey) {
      if (!Array.isArray(out[curKey])) {
        // 空值键首次出现列表项 → 转为数组（标量后跟列表项视为畸形，宽容转数组）
        const prev = out[curKey];
        out[curKey] = Array.isArray(prev) ? prev : [];
      }
      out[curKey].push(stripComment(listMatch[2]).trim());
      pendingList = false;
      continue;
    }

    // 键值：`key: value` 或 `key:`（可能为列表开始）
    const kv = line.match(/^([A-Za-z0-9_./@-]+):\s*(.*)$/);
    if (kv) {
      curKey = kv[1];
      const val = stripComment(kv[2]).trim();
      if (val === "") {
        out[curKey] = ""; // 空值：先作标量，若后续出现 - item 再转数组
        pendingList = true;
      } else {
        out[curKey] = parseInlineValue(val);
        pendingList = false;
      }
      continue;
    }

    // 其它行：忽略（宽松）
  }
  return out;
}

function stripComment(s) {
  // 去掉行内注释（` # ...`），但保留 URL 里的 #（如 fragment）
  return s.replace(/\s+#\s.*$/, "");
}

/**
 * 解析内联值：`[a, b, c]` 流序列 → 数组；标量 → 原样（去引号）。
 * 真实数据源（software/*.yml）用内联格式，如 `licenses: [MIT, GPL-2.0, Zlib]`。
 * @param {string} s 已去注释的原始值
 * @returns {string|string[]}
 */
function parseInlineValue(s) {
  s = stripQuotes(s.trim());
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((x) => stripQuotes(x.trim())).filter((x) => x !== "");
  }
  return s;
}
function stripQuotes(s) {
  s = s.trim();
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 解析单个软件/*.yml → 平台 armory 条目（协议字段名）
 * @param {string} yamlText 单个条目的 YAML 文本
 * @param {string} [fileName] 来源文件名（调试用）
 * @returns {Object|null} { name, description, category, source_url, license, tech_stack } 或 null（无 name）
 */
function parseArmoryEntry(yamlText, fileName) {
  const raw = parseFlatYaml(yamlText);
  const str = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v));
  const name = str(raw.name).trim();
  if (!name) return null;

  const asList = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
  const joinList = (v) => asList(v).filter(Boolean).join(", ");

  return {
    name,
    description: str(raw.description).trim(),
    category: joinList(raw.tags),                 // tags → category
    source_url: (str(raw.source_code_url) || str(raw.website_url) || "").trim(),
    license: joinList(raw.licenses),              // licenses → license
    tech_stack: joinList(raw.platforms),          // platforms → tech_stack
    source_file: fileName || "",
    raw: { website_url: str(raw.website_url) },
  };
}

/**
 * 批量解析多个条目（同步脚本循环复用）
 * @param {Array<{file:string, text:string}>} files
 * @returns {Array<Object>} 有效条目
 */
function parseArmoryEntries(files) {
  const out = [];
  for (const f of files || []) {
    const e = parseArmoryEntry(f.text, f.file);
    if (e) out.push(e);
  }
  return out;
}

export { parseFlatYaml, parseArmoryEntry, parseArmoryEntries };
