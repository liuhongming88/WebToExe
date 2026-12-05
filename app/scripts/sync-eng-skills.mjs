#!/usr/bin/env node
// 工程纪律技能包同步：上游单一来源 → 安装包资源。
//
// 背景（真机 12-05 审计）：`app/src-tauri/resources/eng/<id>/SKILL.md` 通过
// `include_str!` 编译进安装包，但它原本是从 `agents/fusion-core/skills/` 手工复制的。
// `cpp-coding-standards` 曾经漂移成 5.1KB（资源）vs 15.6KB（上游），安装包里的纪律
// 悄悄变旧。除了刻意本地化的技能，其余必须逐字节一致，否则同步脚本或 Rust 单测会失败。
//
// 用法：
//   node app/scripts/sync-eng-skills.mjs            # 把上游复制到资源包
//   node app/scripts/sync-eng-skills.mjs --check    # 只检查，有漂移则退出码 1（CI/发布前用）
//
// 说明：`LOCALIZED` 里的技能是按平台中文语境重写的版本（例如 C++ 规范做了本地化压缩），
// 不参与逐字节同步，只在缺失时补一份。

import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(__dir, '..', '..');
const SRC = join(repo, 'agents', 'fusion-core', 'skills');
const DST = join(repo, 'app', 'src-tauri', 'resources', 'eng');

/** 刻意本地化、不跟随上游逐字节同步的技能 id */
const LOCALIZED = new Set(['cpp-coding-standards']);

const check = process.argv.includes('--check');

async function isDir(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

const ids = (await readdir(DST, { withFileTypes: true }))
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

let copied = 0;
let drift = [];
let missing = [];

for (const id of ids) {
  const srcPath = join(SRC, id, 'SKILL.md');
  const dstPath = join(DST, id, 'SKILL.md');
  let src;
  try {
    src = await readFile(srcPath, 'utf8');
  } catch {
    // 上游没有这个 id：本地化技能可以独立存在；其它技能视为来源缺失
    if (LOCALIZED.has(id)) continue;
    missing.push(id);
    continue;
  }
  let dst = '';
  try {
    dst = await readFile(dstPath, 'utf8');
  } catch {
    if (LOCALIZED.has(id)) {
      // 本地化版本缺文件时不能拿英文上游顶上，明确报错让人补回
      missing.push(`${id}(本地化资源缺失)`);
      continue;
    }
    drift.push(id);
    if (!check) await writeFile(dstPath, src, 'utf8');
    continue;
  }
  if (LOCALIZED.has(id)) continue;
  if (src !== dst) {
    drift.push(id);
    if (!check) {
      await writeFile(dstPath, src, 'utf8');
      copied += 1;
    }
  }
}

const label = check ? '检查' : '同步';
if (missing.length) {
  console.error(`[eng-sync] ${label}失败：上游缺少 ${missing.join(', ')}`);
}
if (drift.length) {
  const verb = check ? '发现漂移' : '已同步';
  console.log(`[eng-sync] ${verb}：${drift.join(', ')}`);
}
if (!check) console.log(`[eng-sync] 完成：${copied} 个文件已更新（共 ${ids.length} 个技能）`);

if (missing.length || (check && drift.length)) process.exit(1);
