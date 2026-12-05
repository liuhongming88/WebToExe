#!/usr/bin/env node
/**
 * batch_tool —— 批量文件处理工具（配置驱动 / 可回滚 / 默认 dry-run）
 *
 * 设计原则：
 *   1. 任何写操作默认只预演（dry-run），必须显式加「真 / real / --apply」才落盘；
 *   2. 每次真实执行写入 journal，支持 `undo` 一键回滚（删除走回收站，不直接抹除）；
 *   3. 命令行与 JSON 配置双入口：简单任务一条命令，复杂编排一个规则文件；
 *   4. 默认跳过 node_modules/.git/target 等噪声目录，避免误伤几万个依赖文件。
 *
 * ── 命令行用法 ────────────────────────────────────────────────────────────
 *   node batch_tool.mjs <目录> [操作] [参数...]
 *   node batch_tool.mjs <目录>                       # 默认 stats
 *   node batch_tool.mjs --config rules.json          # 配置驱动批量编排
 *
 * 操作（中英文均可）：
 *   list   [正则]                    列出文件（可选文件名正则过滤）
 *   stats                            统计：数量/大小/扩展名分布/最大文件
 *   rename <前缀> <后缀> [真]         批量改名 file.txt → 前缀_file.txt后缀
 *   copy   <目标目录> [真]            复制到目标目录（保持相对路径）
 *   move   <目标目录> [真]            移动到目标目录（保持相对路径）
 *   delete [正则] [真]                批量删除（真删时移入回收站，可 undo）
 *   sed    <正则> <替换> [文件正则] [真]  批量文本替换（支持 $1..$9 回引用）
 *   sort   <ext|date|size> [真]       按扩展名/修改年月/大小档归档到子目录
 *   dedup  [真]                       按 SHA-256 内容去重，保留最早一份
 *   manifest <输出.json>              导出文件清单（路径/大小/时间/哈希）
 *   undo                              回滚本目录最近一次真实执行
 *
 * 通用开关（可放在任意位置）：
 *   --apply / 真 / real     确认执行（写操作默认 dry-run）
 *   --all                   不跳过噪声目录
 *   --no-recursive          只处理顶层文件
 *   --include <glob|正则>   只处理匹配路径的文件
 *   --exclude <glob|正则>   排除匹配路径的文件
 *   --min-size <字节>       只处理 >= 指定大小的文件
 *   --max-size <字节>       只处理 <= 指定大小的文件
 *
 * ── 配置格式（rules.json）─────────────────────────────────────────────────
 *   {
 *     "root": "./src",
 *     "dryRun": false,
 *     "steps": [
 *       { "op": "sed", "pattern": "foo", "replacement": "bar", "include": "\\.ts$" },
 *       { "op": "rename", "prefix": "v2", "suffix": "" },
 *       { "op": "sort", "by": "ext" }
 *     ]
 *   }
 *
 * ── 示例 ─────────────────────────────────────────────────────────────────
 *   node batch_tool.mjs ./src list "\.ts$"
 *   node batch_tool.mjs ./out rename v9 .bak --apply
 *   node batch_tool.mjs ./tmp delete ".*\.log$" --apply
 *   node batch_tool.mjs ./src sed foo bar "\.ts$" --apply
 *   node batch_tool.mjs ./photo sort date --apply
 *   node batch_tool.mjs ./photo dedup --apply
 *   node batch_tool.mjs ./photo undo
 *   node batch_tool.mjs --config ./rules.json
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const USAGE = [
  "用法: node batch_tool.mjs <目录> [操作] [参数...]",
  "      node batch_tool.mjs --config <rules.json>   # 配置驱动批量编排",
  "",
  "操作：list | stats | rename | copy | move | delete | sed | sort | dedup | manifest | undo",
  "开关：--apply(真/real) --all --no-recursive --include <glob/正则> --exclude <glob/正则>",
  "      --min-size <字节> --max-size <字节>",
  "",
  "示例：",
  "  node batch_tool.mjs ./src 列出 \\.ts$",
  "  node batch_tool.mjs ./out 重命名 v9 .bak --apply",
  "  node batch_tool.mjs ./tmp 删除 \\.log$ --apply",
  "  node batch_tool.mjs ./src 替换 foo bar \\.ts$ --apply",
  "  node batch_tool.mjs ./photo sort date --apply",
  "  node batch_tool.mjs ./photo dedup --apply",
  "  node batch_tool.mjs ./photo undo",
  "  node batch_tool.mjs --config ./rules.json",
].join("\n");

const NOISE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "target", "dist", "build",
  ".wte-backup", "__pycache__", ".venv", "venv", ".cache", ".idea", ".vscode",
]);
const TEXT_EXT_RE = /\.(md|txt|json|jsonl|ts|tsx|js|jsx|mjs|cjs|vue|css|scss|html|htm|rs|py|sh|ps1|bat|yaml|yml|toml|ini|csv|xml|bak|log)$/i;

const OP_ALIASES = {
  list: ["list", "列出", "ls", "列表"],
  stats: ["stats", "统计", "信息"],
  rename: ["rename", "重命名", "改名"],
  copy: ["copy", "复制"],
  move: ["move", "移动", "mv"],
  delete: ["delete", "删除", "del", "rm"],
  sed: ["sed", "替换", "替换文本"],
  sort: ["sort", "归档", "分类"],
  dedup: ["dedup", "去重"],
  manifest: ["manifest", "清单"],
  undo: ["undo", "回滚", "撤销"],
};
function resolveOp(input) {
  const v = String(input || "stats").toLowerCase();
  for (const [canon, aliases] of Object.entries(OP_ALIASES)) {
    if (aliases.includes(v)) return canon;
  }
  return "stats";
}

function fail(msg, code = 1) {
  process.stderr.write(`❌ ${msg}\n`);
  process.exit(code);
}
function info(msg) {
  process.stdout.write(`${msg}\n`);
}
function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/* ── 参数解析 ────────────────────────────────────────────────────────── */

function parseArgs(argv) {
  const raw = argv.slice(2);
  if (!raw.length || raw[0] === "-h" || raw[0] === "--help") {
    info(USAGE);
    process.exit(0);
  }
  if (raw[0] === "--config" || raw[0] === "-c") {
    if (!raw[1]) fail("--config 需要指定规则文件路径");
    return { configPath: path.resolve(raw[1]) };
  }
  const flags = {
    apply: false, all: false, recursive: true,
    include: null, exclude: null, minSize: 0, maxSize: Infinity,
  };
  const positional = [];
  for (let i = 0; i < raw.length; i += 1) {
    const a = raw[i];
    if (a === "--apply" || a === "真" || a === "real") flags.apply = true;
    else if (a === "--all") flags.all = true;
    else if (a === "--no-recursive") flags.recursive = false;
    else if (a === "--include" || a === "--exclude") {
      const val = raw[++i];
      if (val === undefined) fail(`${a} 需要一个匹配表达式`);
      flags[a === "--include" ? "include" : "exclude"] = val;
    } else if (a === "--min-size" || a === "--max-size") {
      const val = Number(raw[++i]);
      if (!Number.isFinite(val)) fail(`${a} 需要一个数字`);
      flags[a === "--min-size" ? "minSize" : "maxSize"] = val;
    } else positional.push(a);
  }
  const root = path.resolve(positional[0] || ".");
  const op = resolveOp(positional[1]);
  return { root, op, args: positional.slice(2), flags };
}

function requireDir(root) {
  if (!existsSync(root)) fail(`目录不存在：${root}`);
  if (!statSync(root).isDirectory()) fail(`不是目录：${root}`);
}

/** glob → 正则（仅支持 * 与 ?，其余视为正则原样编译） */
function compileMatch(expr, label) {
  if (!expr) return null;
  try {
    if (/[*?]/.test(expr) && !/[\\[\](){}|^$+]/.test(expr)) {
      const escaped = expr.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return new RegExp(`^${escaped}$`);
    }
    return new RegExp(expr);
  } catch (e) {
    fail(`${label} 不是合法表达式：${expr}（${e.message}）`);
  }
}

/** 统一文件收集器：递归 / 噪声排除 / 大小与路径过滤 */
function collectFiles(root, flags = {}) {
  const {
    recursive = true, skipNoise = true,
    include = null, exclude = null, minSize = 0, maxSize = Infinity,
  } = flags;
  const inc = compileMatch(include, "include");
  const exc = compileMatch(exclude, "exclude");
  const out = [];
  function rec(dir) {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      let s;
      try {
        s = statSync(p);
      } catch {
        continue;
      }
      if (s.isDirectory()) {
        if (recursive && !(skipNoise && NOISE_DIRS.has(name))) rec(p);
        continue;
      }
      if (!s.isFile()) continue;
      if (s.size < minSize || s.size > maxSize) continue;
      const rel = path.relative(root, p);
      if (inc && !inc.test(rel) && !inc.test(name)) continue;
      if (exc && (exc.test(rel) || exc.test(name))) continue;
      out.push({ path: p, rel, name, size: s.size, mtime: s.mtimeMs });
    }
  }
  rec(root);
  return out;
}

function uniquePath(target) {
  if (!existsSync(target)) return target;
  const ext = path.extname(target);
  const base = target.slice(0, target.length - ext.length);
  let i = 1;
  while (existsSync(`${base} (${i})${ext}`)) i += 1;
  return `${base} (${i})${ext}`;
}

/* ── journal / 回收站（undo 基础设施）───────────────────────────────── */

function journalPath(root) {
  const h = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `wte-batch-journal-${h}.json`);
}
function trashDir() {
  const d = path.join(os.tmpdir(), `wte-batch-trash-${process.pid}-${Date.now()}`);
  mkdirSync(d, { recursive: true });
  return d;
}
function writeJournal(root, record) {
  writeFileSync(journalPath(root), JSON.stringify({ ...record, at: Date.now() }, null, 2), "utf8");
}
function readJournal(root) {
  const p = journalPath(root);
  if (!existsSync(p)) fail("没有可回滚的记录（本目录尚无真实执行）");
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail(`journal 损坏，无法回滚：${e.message}`);
  }
}

/* ── 各操作实现 ──────────────────────────────────────────────────────── */

function opList(files, filterExpr) {
  const filter = filterExpr ? compileMatch(filterExpr, "文件名过滤") : null;
  const shown = files.filter((f) => (filter ? filter.test(f.name) || filter.test(f.rel) : true));
  shown.sort((a, b) => a.rel.localeCompare(b.rel, "zh"));
  const total = shown.reduce((s, f) => s + f.size, 0);
  info(shown.map((f) => `${f.rel}  ${kb(f.size)}`).join("\n") || "（无匹配文件）");
  info(`\n共 ${shown.length} 个文件，合计 ${kb(total)}`);
}

function opStats(files) {
  const byExt = new Map();
  let total = 0;
  let largest = null;
  for (const f of files) {
    total += f.size;
    if (!largest || f.size > largest.size) largest = f;
    const ext = path.extname(f.name).toLowerCase() || "(无扩展名)";
    byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
  }
  info([
    `文件总数：${files.length}`,
    `总大小：${kb(total)}（${total.toLocaleString()} B）`,
    `最大文件：${largest ? `${largest.rel}（${kb(largest.size)}）` : "无"}`,
    "",
    "按扩展名分布：",
    ...[...byExt.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${k.padEnd(14)} ${v}`),
  ].join("\n"));
}

function opRename(root, files, args, apply) {
  if (args.length < 2) fail("rename 需要 <前缀> <后缀> 两个参数（后缀可为空字符串）");
  const [pre, suf] = [args[0], args[1]];
  if (!pre) fail("前缀不能为空");
  const changes = [];
  for (const f of files) {
    const ext = path.extname(f.name);
    const stem = f.name.slice(0, f.name.length - ext.length);
    if (stem.endsWith(`_${pre}`)) continue; // 幂等：已改过
    const next = `${pre}_${stem}${ext}${suf}`;
    const target = uniquePath(path.join(path.dirname(f.path), next));
    if (target === f.path) continue;
    changes.push({ from: f.path, to: target, rel: f.rel });
  }
  info(changes.map((c) => `  ${apply ? "✔" : "[dry-run]"} ${c.rel} → ${path.basename(c.to)}`).join("\n") || "（无文件需要改名）");
  info(`\n重命名 ${changes.length} 个文件${apply ? "" : "（dry-run，加 --apply 真改）"}`);
  if (apply && changes.length) {
    const done = [];
    for (const c of changes) {
      try {
        renameSync(c.from, c.to);
        done.push(c);
      } catch (e) {
        process.stderr.write(`  ⚠️  ${c.rel}：${e.message}\n`);
      }
    }
    writeJournal(root, { op: "rename", changes: done });
    info(`✅ 已改名 ${done.length} 个；用 undo 可回滚`);
  }
}

function opCopy(files, args, apply) {
  if (!args[0]) fail("copy 需要 <目标目录> 参数");
  const dest = path.resolve(args[0]);
  for (const f of files) {
    const target = path.join(dest, f.rel);
    if (apply) {
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(f.path, target);
    } else {
      info(`  [dry-run] ${f.rel} → ${target}`);
    }
  }
  if (apply) info(`✅ 已复制 ${files.length} 个文件到 ${dest}`);
  else info(`\n复制 ${files.length} 个文件到 ${dest}（dry-run，加 --apply 真拷）`);
}

function opMove(root, files, args, apply) {
  if (!args[0]) fail("move 需要 <目标目录> 参数");
  const dest = path.resolve(args[0]);
  const changes = files.map((f) => {
    const to = uniquePath(path.join(dest, f.rel));
    return { from: f.path, to, rel: f.rel };
  });
  info(changes.map((c) => `  ${apply ? "✔" : "[dry-run]"} ${c.rel} → ${c.to}`).join("\n") || "（无文件可移动）");
  info(`\n移动 ${changes.length} 个文件${apply ? "" : "（dry-run）"}`);
  if (apply && changes.length) {
    const done = [];
    for (const c of changes) {
      try {
        mkdirSync(path.dirname(c.to), { recursive: true });
        renameSync(c.from, c.to);
        done.push(c);
      } catch (e) {
        process.stderr.write(`  ⚠️  ${c.rel}：${e.message}\n`);
      }
    }
    writeJournal(root, { op: "move", changes: done });
    info(`✅ 已移动 ${done.length} 个；用 undo 可回滚`);
  }
}

function opDelete(root, files, args, apply) {
  const filter = args[0] ? compileMatch(args[0], "删除过滤") : null;
  const hit = files.filter((f) => (filter ? filter.test(f.name) || filter.test(f.rel) : true));
  info(hit.map((f) => `  ${apply ? "✔" : "[dry-run]"} 删除 ${f.rel}`).join("\n") || "（无匹配文件）");
  info(`\n删除 ${hit.length} 个文件${apply ? "" : "（dry-run，加 --apply 真删）"}`);
  if (apply && hit.length) {
    // 真删 = 移入回收站（可 undo），绝不直接抹除
    const trash = trashDir();
    const moved = [];
    for (const f of hit) {
      const target = path.join(trash, f.rel);
      try {
        mkdirSync(path.dirname(target), { recursive: true });
        renameSync(f.path, target);
        moved.push({ from: f.path, to: target, rel: f.rel });
      } catch (e) {
        process.stderr.write(`  ⚠️  ${f.rel}：${e.message}\n`);
      }
    }
    writeJournal(root, { op: "delete", changes: moved });
    info(`✅ 已移入回收站 ${moved.length} 个（${trash}）；用 undo 可恢复`);
  }
}

function opSed(root, files, args, apply) {
  if (args.length < 2) fail("sed 需要 <正则> <替换> 两个参数");
  const pat = compileMatch(args[0], "替换正则");
  const repl = args[1];
  const fileFilter = args[2] ? compileMatch(args[2], "文件过滤") : null;
  const hit = files.filter((f) =>
    fileFilter ? fileFilter.test(f.name) || fileFilter.test(f.rel) : TEXT_EXT_RE.test(f.name),
  );
  const snapshots = [];
  let changedFiles = 0;
  let totalRepl = 0;
  for (const f of hit) {
    let text;
    try {
      text = readFileSync(f.path, "utf8");
    } catch {
      process.stderr.write(`  ⚠️  读不动（二进制？）：${f.rel}\n`);
      continue;
    }
    const globalPat = new RegExp(pat.source, "g"); // 批量替换语义：全文所有命中都换，不是只换首个
    if (!globalPat.test(text)) continue;
    globalPat.lastIndex = 0;
    const count = (text.match(globalPat) ?? []).length;
    const next = text.replace(globalPat, repl);
    if (apply) {
      writeFileSync(f.path, next);
      snapshots.push({ path: f.path, before: text });
    }
    changedFiles += 1;
    totalRepl += count;
    info(`  ${apply ? "✔" : "[dry-run]"} ${f.rel}（替换 ${count} 处）`);
  }
  info(`\n替换完成：${changedFiles} 个文件，共 ${totalRepl} 处${apply ? "" : "（dry-run，加 --apply 真写）"}`);
  if (apply && snapshots.length) {
    writeJournal(root, { op: "sed", snapshots });
    info(`✅ 已写入 ${snapshots.length} 个文件；用 undo 可回滚`);
  }
}

function sortTarget(f, by, root) {
  let bucket;
  if (by === "ext") bucket = path.extname(f.name).toLowerCase().replace(/^\./, "") || "no-ext";
  else if (by === "date") {
    const d = new Date(f.mtime);
    bucket = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  } else if (by === "size") {
    bucket = f.size < 1024 ? "0-1KB" : f.size < 1024 * 1024 ? "1KB-1MB" : f.size < 10 * 1024 * 1024 ? "1-10MB" : "10MB+";
  } else fail(`sort 不支持的归档方式：${by}（可选 ext / date / size）`);
  return path.join(root, String(bucket).replace(/[^\w\u4e00-\u9fa5.-]/g, "_"), f.name);
}

function opSort(root, files, args, apply) {
  const by = String(args[0] || "ext").toLowerCase();
  const changes = files.map((f) => {
    const to = uniquePath(sortTarget(f, by, root));
    return { from: f.path, to, rel: f.rel };
  }).filter((c) => c.from !== c.to);
  info(changes.map((c) => `  ${apply ? "✔" : "[dry-run]"} ${c.rel} → ${path.relative(root, c.to)}`).join("\n") || "（无需归档）");
  info(`\n归档 ${changes.length} 个文件（by=${by}）${apply ? "" : "（dry-run）"}`);
  if (apply && changes.length) {
    const done = [];
    for (const c of changes) {
      try {
        mkdirSync(path.dirname(c.to), { recursive: true });
        renameSync(c.from, c.to);
        done.push(c);
      } catch (e) {
        process.stderr.write(`  ⚠️  ${c.rel}：${e.message}\n`);
      }
    }
    writeJournal(root, { op: "sort", changes: done });
    info(`✅ 已归档 ${done.length} 个；用 undo 可回滚`);
  }
}

function opDedup(root, files, apply) {
  const groups = new Map();
  for (const f of files) {
    if (f.size === 0) continue;
    let h;
    try {
      h = createHash("sha256").update(readFileSync(f.path)).digest("hex");
    } catch {
      continue;
    }
    if (!groups.has(h)) groups.set(h, []);
    groups.get(h).push(f);
  }
  const dups = [];
  let freed = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.mtime - b.mtime);
    for (const f of list.slice(1)) {
      dups.push(f);
      freed += f.size;
    }
  }
  info(dups.map((f) => `  ${apply ? "✔" : "[dry-run]"} 重复 ${f.rel}（${kb(f.size)}）`).join("\n") || "（无重复文件）");
  info(`\n重复 ${dups.length} 个，可回收 ${kb(freed)}`);
  if (apply && dups.length) {
    const trash = trashDir();
    const moved = [];
    for (const f of dups) {
      const target = path.join(trash, f.rel);
      try {
        mkdirSync(path.dirname(target), { recursive: true });
        renameSync(f.path, target);
        moved.push({ from: f.path, to: target, rel: f.rel });
      } catch (e) {
        process.stderr.write(`  ⚠️  ${f.rel}：${e.message}\n`);
      }
    }
    writeJournal(root, { op: "dedup", changes: moved });
    info(`✅ 已移入回收站 ${moved.length} 个（可 undo）`);
  }
}

function opManifest(root, files, args) {
  if (!args[0]) fail("manifest 需要 <输出.json> 参数");
  const out = path.resolve(args[0]);
  const list = files.map((f) => {
    let sha = "";
    try {
      sha = createHash("sha256").update(readFileSync(f.path)).digest("hex");
    } catch {
      /* 忽略读不动的文件 */
    }
    return { path: f.rel, bytes: f.size, mtime: new Date(f.mtime).toISOString(), sha256: sha };
  });
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ root: path.resolve(root), generatedAt: new Date().toISOString(), count: list.length, files: list }, null, 2), "utf8");
  info(`✅ 清单已导出：${out}（${list.length} 条）`);
}

function opUndo(root) {
  const j = readJournal(root);
  let restored = 0;
  if (j.op === "sed") {
    for (const s of j.snapshots ?? []) {
      try {
        writeFileSync(s.path, s.before);
        restored += 1;
      } catch (e) {
        process.stderr.write(`  ⚠️  ${s.path}：${e.message}\n`);
      }
    }
  } else {
    for (const c of j.changes ?? []) {
      try {
        mkdirSync(path.dirname(c.from), { recursive: true });
        renameSync(c.to, c.from);
        restored += 1;
      } catch (e) {
        process.stderr.write(`  ⚠️  ${c.rel ?? c.to}：${e.message}\n`);
      }
    }
  }
  rmSync(journalPath(root), { force: true });
  info(`✅ 已回滚 ${restored} 项（原操作：${j.op}，${new Date(j.at).toLocaleString()}）`);
}

/* ── 配置驱动 ────────────────────────────────────────────────────────── */

function runConfig(configPath) {
  if (!existsSync(configPath)) fail(`规则文件不存在：${configPath}`);
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    fail(`规则文件不是合法 JSON：${e.message}`);
  }
  if (!cfg.root) fail("规则文件缺少 root 字段");
  const root = path.resolve(path.dirname(configPath), cfg.root);
  requireDir(root);
  const steps = Array.isArray(cfg.steps) ? cfg.steps : [];
  if (!steps.length) fail("规则文件 steps 为空，没有可执行步骤");
  const globalApply = cfg.dryRun === false;
  info(`📋 配置驱动：${root} · ${steps.length} 步 · ${globalApply ? "真实执行" : "dry-run"}`);
  const baseFlags = { recursive: cfg.recursive !== false, skipNoise: cfg.skipNoise !== false };
  steps.forEach((step, i) => {
    const op = resolveOp(step.op);
    const apply = step.apply === undefined ? globalApply : !!step.apply;
    info(`\n── 步骤 ${i + 1}/${steps.length}：${op} ${apply ? "[APPLY]" : "[dry-run]"} ──`);
    const files = collectFiles(root, { ...baseFlags, ...(step.filter ?? {}) });
    const args = step.args ?? [];
    switch (op) {
      case "list": opList(files, args[0]); break;
      case "stats": opStats(files); break;
      case "rename": opRename(root, files, args, apply); break;
      case "copy": opCopy(files, args, apply); break;
      case "move": opMove(root, files, args, apply); break;
      case "delete": opDelete(root, files, args, apply); break;
      case "sed": opSed(root, files, args, apply); break;
      case "sort": opSort(root, files, args, apply); break;
      case "dedup": opDedup(root, files, apply); break;
      case "manifest": opManifest(root, files, args); break;
      case "undo": opUndo(root); break;
      default: info(`（跳过未知操作 ${step.op}）`);
    }
  });
}

/* ── 入口 ────────────────────────────────────────────────────────────── */

function main() {
  const parsed = parseArgs(process.argv);
  if (parsed.configPath) return runConfig(parsed.configPath);
  const { root, op, args, flags } = parsed;
  requireDir(root);
  info(`目录：${root}`);
  if (op === "undo") return opUndo(root);
  const files = collectFiles(root, {
    recursive: flags.recursive,
    skipNoise: !flags.all,
    include: flags.include,
    exclude: flags.exclude,
    minSize: flags.minSize,
    maxSize: flags.maxSize,
  });
  switch (op) {
    case "list": opList(files, args[0]); break;
    case "stats": opStats(files); break;
    case "rename": opRename(root, files, args, flags.apply); break;
    case "copy": opCopy(files, args, flags.apply); break;
    case "move": opMove(root, files, args, flags.apply); break;
    case "delete": opDelete(root, files, args, flags.apply); break;
    case "sed": opSed(root, files, args, flags.apply); break;
    case "sort": opSort(root, files, args, flags.apply); break;
    case "dedup": opDedup(root, files, flags.apply); break;
    case "manifest": opManifest(root, files, args); break;
    default: opStats(files); break;
  }
}

main();
