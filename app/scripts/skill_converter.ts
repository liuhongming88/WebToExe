#!/usr/bin/env node
/**
 * skill_converter.ts · 外部 SKILL.md → 平台原生 get_system_prompt 插件契约（V8.2）
 *
 * 背景：mattpocock/skills、obra/superpowers 这类社区技能包是「SKILL.md + references/」
 * 的开放格式（YAML frontmatter: name / description + Markdown 正文）。本平台原生的
 * 技能插件契约是：
 *   plugins/<id>/
 *     plugin.json    { type:"skill", runtime:"none", entry:"prompt.md", methods:[], ... }
 *     prompt.md      正文（主脑经 get_system_prompt 加载）
 *     .contract.json { contractVersion, installedAt, source }
 *
 * 本脚本做且只做「格式合同化」：不改写正文语义、不编造内容、不联网。
 * 转换后即可被平台插件运行时识别为原生技能（runtime=none，绝无入口进程）。
 *
 * 用法（Windows / macOS / Linux 通用）：
 *   node --experimental-strip-types scripts/skill_converter.ts --src <SKILL.md 或其父目录>
 *   ... 可选：--out <plugins 目录，缺省 %APPDATA%/WebToExeLhm/plugins>
 *            --id <插件 id>（仅单文件转换时有效；缺省由 name 推导）
 *            --dry（只打印将产出的清单，不落盘）
 *            --force（覆盖已存在的同 id 插件目录）
 *
 * 退出码：0 全部成功；1 有文件被跳过/失败（详情见 stdout 尾部 JSON）。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

type SkillSource = {
  /** SKILL.md 绝对路径 */
  file: string;
  /** 来源目录名（用作 id 兜底） */
  dirName: string;
};

type ConvertResult = {
  source: string;
  id: string;
  name: string;
  ok: boolean;
  reason?: string;
  outDir?: string;
  bytes?: number;
};

const HOST_MIN_VERSION = "8.2.0";
const CONTRACT_VERSION = "0.1.0";
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const MAX_PROMPT_BYTES = 1024 * 1024;

function usage(): string {
  return [
    "skill_converter.ts — 外部 SKILL.md → 平台原生技能插件契约",
    "",
    "  --src <path>    必需：单个 SKILL.md 文件，或包含若干 <skill>/SKILL.md 的目录",
    "  --out <dir>     可选：插件输出目录（缺省 %APPDATA%/WebToExeLhm/plugins）",
    "  --id <id>       可选：单文件转换时的插件 id（缺省由 name / 目录名推导）",
    "  --dry           可选：只打印将产出的清单，不落盘",
    "  --force         可选：覆盖已存在的同 id 插件目录",
    "",
    "示例：node --experimental-strip-types scripts/skill_converter.ts --src ./skills/mattpocock-skills",
  ].join("\n");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(name);
}

/** 平台插件目录：优先 --out，其次 %APPDATA%/WebToExeLhm/plugins（跨平台兜底）。 */
function defaultPluginsDir(): string {
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA;
    if (appdata) return path.join(appdata, "WebToExeLhm", "plugins");
  } else if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "WebToExeLhm", "plugins");
  }
  return path.join(os.homedir(), ".local", "share", "WebToExeLhm", "plugins");
}

/** 极简 YAML frontmatter 解析：只取 name / description 两个键（支持单双引号与多行）。 */
function parseFrontmatter(md: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {};
  if (!md.startsWith("---")) return { meta, body: md };
  const end = md.indexOf("\n---", 3);
  if (end < 0) return { meta, body: md };
  const head = md.slice(3, end).split(/\r?\n/);
  const body = md.slice(md.indexOf("\n", end + 1) + 1);
  let currentKey = "";
  for (const rawLine of head) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      currentKey = kv[1].toLowerCase();
      let v = kv[2].trim();
      if (
        (v.startsWith('"') && v.endsWith('"') && v.length > 1) ||
        (v.startsWith("'") && v.endsWith("'") && v.length > 1)
      ) {
        v = v.slice(1, -1);
      }
      meta[currentKey] = v;
    } else if (currentKey && /^\s+/.test(line)) {
      // 续行（YAML 折叠）：拼到上一个键
      meta[currentKey] = `${meta[currentKey] ?? ""} ${line.trim()}`.trim();
    }
  }
  return { meta, body };
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "external-skill"
  );
}

/** 收集待转换的 SKILL.md（单文件或目录下一层 <skill>/SKILL.md）。 */
function collect(src: string): SkillSource[] {
  const abs = path.resolve(src);
  if (!fs.existsSync(abs)) throw new Error(`路径不存在：${abs}`);
  const st = fs.statSync(abs);
  if (st.isFile()) {
    if (path.basename(abs).toLowerCase() !== "skill.md") {
      throw new Error(`不是 SKILL.md：${abs}`);
    }
    return [{ file: abs, dirName: path.basename(path.dirname(abs)) }];
  }
  const out: SkillSource[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(abs, entry.name, "SKILL.md");
    if (fs.existsSync(candidate)) out.push({ file: candidate, dirName: entry.name });
  }
  // 目录自身就是技能目录（含 SKILL.md）也支持
  const selfSkill = path.join(abs, "SKILL.md");
  if (!out.length && fs.existsSync(selfSkill)) {
    out.push({ file: selfSkill, dirName: path.basename(abs) });
  }
  return out;
}

/**
 * 生成 prompt.md：保留原文（正文 + 参考文件清单），只在头部补一段平台消费说明。
 * 「不删原文」是刻意的：技能价值全在正文，转换层不应有语义损失。
 */
function buildPromptMd(src: SkillSource, meta: Record<string, string>, body: string): string {
  const dir = path.dirname(src.file);
  const refs: string[] = [];
  for (const sub of ["references", "scripts", "assets"]) {
    const d = path.join(dir, sub);
    if (!fs.existsSync(d)) continue;
    const walk = (base: string) => {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        const p = path.join(base, e.name);
        if (e.isDirectory()) walk(p);
        else refs.push(path.relative(dir, p).replace(/\\/g, "/"));
      }
    };
    walk(d);
  }
  const head = [
    `# 外部技能（已转为平台原生技能）：${meta.name || src.dirName}`,
    "",
    "> 本文件由 skill_converter.ts 从上游 SKILL.md 自动生成；正文逐字保留，未做语义改写。",
    `> 上游目录：${dir}`,
    meta.description ? `> 触发场景：${meta.description}` : "",
    refs.length ? `> 随附资源（相对上游目录）：${refs.join("、")}` : "",
    "",
    "---",
    "",
  ]
    .filter(Boolean)
    .join("\n");
  return head + body.trimEnd() + "\n";
}

function convertOne(src: SkillSource, outRoot: string, opts: { id?: string; dry: boolean; force: boolean }): ConvertResult {
  const raw = fs.readFileSync(src.file, "utf8");
  const { meta, body } = parseFrontmatter(raw);
  const displayName = (meta.name || src.dirName).trim();
  const wanted = opts.id ?? (meta.name ? slugify(meta.name) : slugify(src.dirName));
  const id = ID_RE.test(wanted) ? wanted : slugify(wanted);
  if (!body.trim()) {
    return { source: src.file, id, name: displayName, ok: false, reason: "正文为空，拒绝生成空技能" };
  }
  const prompt = buildPromptMd(src, meta, body);
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    return { source: src.file, id, name: displayName, ok: false, reason: "prompt.md 超过 1MB 上限" };
  }
  const outDir = path.join(outRoot, id);
  if (fs.existsSync(outDir) && !opts.force && !opts.dry) {
    return { source: src.file, id, name: displayName, ok: false, reason: "同名插件已存在（加 --force 覆盖）" };
  }
  const manifest = {
    id,
    name: displayName,
    version: "1.0.0",
    type: "skill",
    author: "skill-converter",
    description: meta.description || `由外部 SKILL.md 转换的原生技能（来源：${path.basename(path.dirname(src.file))}）`,
    entry: "prompt.md",
    runtime: "none",
    enabled: true,
    methods: [],
    hostMinVersion: HOST_MIN_VERSION,
  };
  const contract = {
    contractVersion: CONTRACT_VERSION,
    installedAt: Date.now(),
    source: "skill-converter",
    upstream: src.file,
  };
  if (!opts.dry) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
    fs.writeFileSync(path.join(outDir, "prompt.md"), prompt, "utf8");
    fs.writeFileSync(path.join(outDir, ".contract.json"), JSON.stringify(contract), "utf8");
  }
  return { source: src.file, id, name: displayName, ok: true, outDir, bytes: Buffer.byteLength(prompt, "utf8") };
}

function main(): number {
  if (flag("--help") || flag("-h") || process.argv.length <= 2) {
    console.log(usage());
    return 0;
  }
  const src = arg("--src");
  if (!src) {
    console.error("缺少 --src（SKILL.md 文件或其父目录）");
    console.log(usage());
    return 1;
  }
  const outRoot = path.resolve(arg("--out") ?? defaultPluginsDir());
  const id = arg("--id");
  const dry = flag("--dry");
  const force = flag("--force");

  let sources: SkillSource[];
  try {
    sources = collect(src);
  } catch (e) {
    console.error(`收集失败：${(e as Error).message}`);
    return 1;
  }
  if (!sources.length) {
    console.error(`未找到任何 SKILL.md：${path.resolve(src)}`);
    return 1;
  }
  if (id && sources.length > 1) {
    console.error("--id 仅适用于单文件转换；批量转换按各自 name 推导 id");
    return 1;
  }

  const results = sources.map((s) => convertOne(s, outRoot, { id, dry, force }));
  const failed = results.filter((r) => !r.ok);
  console.log(`[skill-converter] ${dry ? "（dry-run）" : ""}输出目录：${outRoot}`);
  for (const r of results) {
    const mark = r.ok ? "✅" : "❌";
    console.log(`${mark} ${r.name}  →  ${r.id}${r.ok ? `（prompt.md ${r.bytes} 字节）` : `：${r.reason}`}`);
  }
  console.log(
    `[skill-converter] 成功 ${results.length - failed.length} / 失败 ${failed.length}；` +
      `转换后即为平台原生技能插件（runtime=none，主脑经 get_system_prompt 加载 prompt.md）`,
  );
  console.log(JSON.stringify({ ok: !failed.length, out: outRoot, dry, results }, null, 2));
  return failed.length ? 1 : 0;
}

process.exitCode = main();
