#!/usr/bin/env node
/**
 * batch_tool —— 批量处理指定目录里的文件（列表/重命名/复制/删除/统计/批量替换）。
 *
 * 用法：
 *   node batch_tool.mjs <目录> [操作] [参数...]
 *   node batch_tool.mjs <目录>                 # 默认 stats
 *
 * 操作：
 *   list [正则]                              列出目录中所有文件（可选按文件名正则过滤）
 *   rename <前缀> <后缀> [递归] [dryRun]      批量重命名：file.txt → 前缀_file.后缀
 *                                             递归=包含子目录；dryRun=只打印不实际改
 *   copy <目标目录> [递归] [dryRun]           批量复制到目标目录（保持相对路径）
 *   delete [正则] [dryRun]                   批量删除（默认递归，必须显式写 dryRun 才只打印）
 *   stats                                    文件数 / 总字节 / 按扩展名分布 / 最大文件
 *   sed <正则> <替换> [文件正则] [dryRun]     批量文本替换（仅文本文件；正则支持 $1..$9 回引用）
 *
 * 示例：
 *   node batch_tool.mjs ./src list "\.ts$"
 *   node batch_tool.mjs ./out rename "v2" "bak"
 *   node batch_tool.mjs ./out copy ./backup
 *   node batch_tool.mjs ./tmp delete ".*\.log$"
 *   node batch_tool.mjs ./src sed "foo" "bar" "\.ts$"
 *
 * 安全：
 *   - 删除默认是「dry-run 打印」，加 `real` 参数才真删；
 *   - 目标目录不存在时自动创建；
 *   - 重命名目标已存在 → 加序号后缀不覆盖；
 *   - 所有统计/列表不修改任何文件。
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

const USAGE = [
  "用法: node batch_tool.mjs <目录> [操作] [参数...]",
  "      （操作支持中英文：list / 列出，rename / 重命名，copy / 复制，",
  "       delete / 删除，stats / 统计，sed / 替换；缺省 = stats）",
  "",
  "操作与参数：",
  "  list [正则]                 列出目录中所有文件（可选按文件名正则过滤）",
  "  rename <前缀> <后缀> [真]   批量重命名 file.txt → 前缀_file.txt后缀",
  "  copy <目标目录> [真]        批量复制到目标目录（保持相对路径）",
  "  delete [文件名正则] [真]    批量删除（默认 dry-run，加 真 才真删）",
  "  stats                       文件数 / 总大小 / 扩展名分布 / 最大文件",
  "  sed <正则> <替换> [文件正则] [真]  批量文本替换（支持 $1..$9 回引用）",
  "",
  "示例：",
  "  node batch_tool.mjs ./src 列出 \\.ts$",
  "  node batch_tool.mjs ./out 重命名 v2 .bak",
  "  node batch_tool.mjs ./out 复制 ./backup",
  "  node batch_tool.mjs ./tmp 删除 \\.log$",
  "  node batch_tool.mjs ./src 替换 foo bar \\.ts$",
].join("\n");

function fail(msg, code = 1) {
  process.stderr.write(`❌ ${msg}\n`);
  process.exit(code);
}

const OP_ALIASES = {
  list: ["list", "列出", "ls", "列表"],
  rename: ["rename", "重命名", "改名"],
  copy: ["copy", "复制"],
  delete: ["delete", "删除", "del", "rm"],
  stats: ["stats", "统计", "信息"],
  sed: ["sed", "替换", "替换文本"],
};
function resolveOp(input) {
  const v = String(input || "stats").toLowerCase();
  for (const [canon, aliases] of Object.entries(OP_ALIASES)) {
    if (aliases.includes(v)) return canon;
  }
  return "stats";
}

function parseArgs() {
  const raw = process.argv.slice(2);
  if (!raw.length || raw[0] === "-h" || raw[0] === "--help") {
    process.stdout.write(USAGE + "\n");
    process.exit(0);
  }
  const root = path.resolve(raw[0]);
  const op = resolveOp(raw[1]);
  // 把「真 / real / 不递归」这类开关从参数里摘出来，避免泄漏给各 op 当位置参数
  const switchSet = new Set(["真", "real", "不递归"]);
  const args = raw.slice(2).filter((a) => !switchSet.has(a));
  const isReal = raw.slice(2).some((a) => a === "真" || a === "real");
  const recursive = !raw.slice(2).some((a) => a === "不递归");
  return { root, op, args, isReal, recursive };
}

function requireDir(root) {
  if (!existsSync(root)) fail(`目录不存在：${root}`);
  if (!statSync(root).isDirectory()) fail(`不是目录：${root}`);
}

function walkFiles(root, recursive) {
  const out = [];
  function rec(dir) {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      const s = statSync(p);
      if (s.isDirectory()) {
        if (recursive) rec(p);
        continue;
      }
      out.push({ path: p, rel: path.relative(root, p), name, size: s.size, mtime: s.mtimeMs });
    }
  }
  rec(root);
  return out;
}

function compileRe(src, label) {
  try {
    return new RegExp(src);
  } catch (e) {
    fail(`${label} 不是合法正则：${src}（${e.message}）`);
  }
}

function uniquePath(target) {
  if (!existsSync(target)) return target;
  const ext = path.extname(target);
  const base = target.slice(0, target.length - ext.length);
  let i = 1;
  while (existsSync(`${base} (${i})${ext}`)) i += 1;
  return `${base} (${i})${ext}`;
}

/* ---------- 各操作实现 ---------- */

function opList(root, args, recursive) {
  const filter = args.length ? compileRe(args[0], "文件名过滤") : null;
  const files = walkFiles(root, recursive);
  const shown = filter ? files.filter((f) => filter.test(f.name)) : files;
  shown.sort((a, b) => a.rel.localeCompare(b.rel, "zh"));
  const total = shown.reduce((s, f) => s + f.size, 0);
  process.stdout.write(
    shown.map((f) => `${f.rel}  ${(f.size / 1024).toFixed(1)} KB`).join("\n") +
      `\n\n共 ${shown.length} 个文件，合计 ${(total / 1024).toFixed(1)} KB`,
  );
}

function opRename(root, args, recursive, isReal) {
  if (args.length < 2) fail("rename 需要 <前缀> <后缀> 两个参数");
  const [pre, suf] = [args[0], args[1]];
  if (!pre || !suf) fail("前缀与后缀都不能为空");
  const files = walkFiles(root, recursive);
  let changed = 0;
  for (const f of files) {
    const ext = path.extname(f.name);
    const stem = f.name.slice(0, f.name.length - ext.length);
    // 跳过已符合「pre_stem.suf」或带后缀的，幂等
    if (stem.endsWith(`_${pre}`)) continue;
    const next = `${pre}_${stem}${ext}${suf}`;
    const target = uniquePath(path.join(path.dirname(f.path), next));
    if (f.path === target) continue;
    if (isReal) {
      try {
        renameSync(f.path, target);
        changed += 1;
        process.stdout.write(`  ${f.rel} → ${path.relative(root, target)}\n`);
      } catch (e) {
        process.stderr.write(`  ⚠️  ${f.rel}：${e.message}\n`);
      }
    } else {
      changed += 1;
      process.stdout.write(`  [dry-run] ${f.rel} → ${path.relative(root, target)}\n`);
    }
  }
  process.stdout.write(
    `\n重命名 ${changed} 个文件${isReal ? "" : "（dry-run，加 real 真改）"}\n`,
  );
}

function opCopy(root, args, recursive, isReal) {
  if (!args[0]) fail("copy 需要 <目标目录> 参数");
  const dest = path.resolve(args[0]);
  const files = walkFiles(root, recursive);
  if (isReal) {
    mkdirSync(dest, { recursive: true });
    for (const f of files) {
      const target = path.join(dest, f.rel);
      if (recursive) mkdirSync(path.dirname(target), { recursive: true });
      cpSync(f.path, target);
    }
    process.stdout.write(`✅ 已复制 ${files.length} 个文件到 ${dest}\n`);
  } else {
    for (const f of files) process.stdout.write(`  [dry-run] ${f.rel} → ${path.join(dest, f.rel)}\n`);
    process.stdout.write(`\n复制 ${files.length} 个文件到 ${dest}（dry-run，加 real 真拷）\n`);
  }
}

function opDelete(root, args, recursive, isReal) {
  const filter = args[0] ? compileRe(args[0], "删除过滤") : null;
  const files = walkFiles(root, recursive).filter((f) => (filter ? filter.test(f.name) : true));
  if (isReal) {
    for (const f of files) rmSync(f.path);
    process.stdout.write(`✅ 已删除 ${files.length} 个文件\n`);
  } else {
    for (const f of files) process.stdout.write(`  [dry-run] 删除 ${f.rel}\n`);
    process.stdout.write(`\n删除 ${files.length} 个文件（dry-run，加 real 真删）\n`);
  }
}

function opStats(root, recursive) {
  const files = walkFiles(root, recursive);
  const byExt = new Map();
  let total = 0;
  let largest = null;
  for (const f of files) {
    total += f.size;
    if (!largest || f.size > largest.size) largest = f;
    const ext = path.extname(f.name).toLowerCase() || "(无扩展名)";
    byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
  }
  process.stdout.write(
    [
      `文件总数：${files.length}`,
      `总大小：${(total / 1024).toFixed(1)} KB（${total.toLocaleString()} B）`,
      `最大文件：${largest ? `${path.relative(root, largest.path)}（${(largest.size / 1024).toFixed(1)} KB）` : "无"}`,
      "",
      "按扩展名分布：",
      ...[...byExt.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `  ${k.padEnd(12)} ${v}`),
    ].join("\n"),
  );
}

function opSed(root, args, recursive, isReal) {
  if (args.length < 2) fail("sed 需要 <正则> <替换> 两个参数");
  const pat = compileRe(args[0], "替换正则");
  const repl = args[1];
  const fileFilter = args[2] ? compileRe(args[2], "文件过滤") : null;
  const files = walkFiles(root, recursive).filter((f) =>
    fileFilter
      ? fileFilter.test(f.name)
      : /\.(md|txt|json|ts|js|vue|css|rs|py|sh|ps1|html|yaml|yml|bak)$/i.test(f.name),
  );
  let changedFiles = 0;
  let totalRepl = 0;
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f.path, "utf8");
    } catch {
      process.stderr.write(`  ⚠️  读不动（二进制？）：${f.rel}\n`);
      continue;
    }
    const count = (text.match(new RegExp(pat.source, "g")) ?? []).length;
    if (!count) continue;
    const next = text.replace(pat, repl);
    if (isReal) writeFileSync(f.path, next);
    changedFiles += 1;
    totalRepl += count;
    process.stdout.write(
      `  ${isReal ? "✔" : "[dry-run]"} ${f.rel}（替换 ${count} 处）\n`,
    );
  }
  process.stdout.write(
    `\n替换完成：${changedFiles} 个文件，共 ${totalRepl} 处${isReal ? "" : "（dry-run，加 real 真写）"}\n`,
  );
}

/* ---------- 入口 ---------- */

const { root, op, args, isReal, recursive } = parseArgs();
requireDir(root);
process.stdout.write(`目录：${root}\n`);
switch (op) {
  case "list":
    opList(root, args, recursive);
    break;
  case "rename":
    opRename(root, args, recursive, isReal);
    break;
  case "copy":
    opCopy(root, args, recursive, isReal);
    break;
  case "delete":
    opDelete(root, args, recursive, isReal);
    break;
  case "sed":
    opSed(root, args, recursive, isReal);
    break;
  case "stats":
  default:
    opStats(root, recursive);
    break;
}
