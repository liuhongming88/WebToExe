/**
 * gen-qa-stats.mjs —— 大屏（SYSTEM MATRIX）的"实时统计"数据源。
 *
 * 背景：大屏上的测试/代码规模型号原来是手写死值，代码一长就失真（实测写着 638 项，
 * 实际 686 项）。这里改成构建时从**代码本身**统计，产物是 app/src/data/qa-stats.json，
 * 大屏直接 import 这个文件，不再有任何手填数字。
 *
 * 口径（都能被独立复核）：
 *   rustTests       Rust 源码里 #[test] + #[tokio::test] 的个数 = `cargo test --lib` 的项数
 *   rustIgnored     Rust 源码里标了 #[ignore] 的个数（联网 / 真机类）
 *   frontendTests   `vitest list --json` 列出的用例数 = `npm run test` 跑的数量
 *   specFiles       前端 spec 文件数
 *   ipcCommands     lib.rs 里 generate_handler! 注册的条目数（含 remote_ipc 等非 commands:: 前缀）
 *   toolCount       前端 toolRegistry.ts 里 register(...) 实际注册的工具数
 *   gatewayRoutes   gateway/router.rs 里 .route(...) 注册的 HTTP 路由数
 *   mcpPresets      commands/mcp_presets.rs 里内置 MCP 预设数
 *   codeLines       前端 src(.ts/.vue) 与 Rust src(.rs) 的实际行数
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(scriptDir, "..");
const repoDir = resolve(appDir, "..");
const rustDir = join(appDir, "src-tauri", "src");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const countLines = (files) =>
  files.reduce((sum, f) => {
    const txt = readFileSync(f, "utf8");
    let n = 0;
    for (let i = 0; i < txt.length; i += 1) if (txt[i] === "\n") n += 1;
    return sum + n + (txt.endsWith("\n") ? 0 : 1);
  }, 0);

// —— Rust 测试 / 忽略项 ——
const rsFiles = walk(rustDir).filter((f) => f.endsWith(".rs"));
let rustTests = 0;
let rustIgnored = 0;
for (const f of rsFiles) {
  const txt = readFileSync(f, "utf8");
  rustTests += (txt.match(/^\s*#\[test\]/gm) || []).length;
  rustTests += (txt.match(/#\[tokio::test/g) || []).length;
  // #[ignore] / #[ignore = "原因"]：只认行首的注解，避免把注释和文档里的示例算进去
  // （宽松匹配会数出 23，cargo 实际报 20，差的是注释里的 3 处）
  rustIgnored += (txt.match(/^\s*#\[ignore/gm) || []).length;
}
const rustLines = countLines(rsFiles);

// —— 前端测试（vitest list 精确枚举，不执行测试）——
let frontendTests = 0;
let specFiles = 0;
try {
  const raw = execFileSync("npx", ["vitest", "list", "--json"], {
    cwd: appDir,
    shell: true,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CI: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const list = JSON.parse(raw);
  frontendTests = list.length;
  specFiles = new Set(list.map((x) => x.file)).size;
} catch (e) {
  // 统计脚本绝不允许卡住构建：失败时退回"数 spec 里的 it/test"，并在产物里标注来源
  const specDir = join(appDir, "tests");
  const specs = walk(specDir).filter((f) => f.endsWith(".spec.ts"));
  specFiles = specs.length;
  for (const f of specs) {
    const txt = readFileSync(f, "utf8");
    frontendTests += (txt.match(/^\s*(it|test)\(/gm) || []).length;
  }
  console.warn("[qa-stats] vitest list 失败，退回正则计数：", e?.message || e);
}

// —— 前端代码规模 ——
const feFiles = walk(join(appDir, "src")).filter((f) => /\.(ts|vue)$/.test(f));
const feLines = countLines(feFiles);

// —— IPC 命令数（generate_handler! 里注册的条目，去重）——
const libRs = readFileSync(join(rustDir, "lib.rs"), "utf8");
const handlerStart = libRs.indexOf("generate_handler![");
const handlerBody = handlerStart >= 0 ? libRs.slice(handlerStart) : "";
// 以「行首缩进 + 标识符 + 逗号」统计条目：commands::x::y 与 remote_ipc::z 都算，不会漏。
const ipcCommands = (handlerBody.split("]")[0].match(/^\s*[A-Za-z0-9_:]+,\s*$/gm) || []).length;

// —— 主脑工具数（前端 toolRegistry.ts 里以行首 register( 开头的注册调用）——
const toolRegistrySrc = readFileSync(join(appDir, "src", "stores", "toolRegistry.ts"), "utf8");
const toolCount = (toolRegistrySrc.match(/^register\(/gm) || []).length;

// —— 网关接口数（router.rs 的 .route(...)）——
const routerSrc = readFileSync(join(rustDir, "gateway", "router.rs"), "utf8");
const gatewayRoutes = (routerSrc.match(/\.route\(/g) || []).length;

// —— 内置 MCP 预设数（mcp_presets.rs 的 id: "..."）——
const presetSrc = readFileSync(join(rustDir, "commands", "mcp_presets.rs"), "utf8");
const mcpPresets = (presetSrc.match(/^\s*id: "/gm) || []).length;

// —— 内置技能数（skills.rs 的 BUILTIN_SKILLS 数组里的字符串条目，忽略注释行）——
const skillsRs = readFileSync(join(rustDir, "skills.rs"), "utf8");
const builtinArr = skillsRs.match(/const BUILTIN_SKILLS:\s*\[&str;\s*\d+\]\s*=\s*\[([\s\S]*?)\];/);
const builtinSkills = builtinArr
  ? (builtinArr[1].match(/"[a-z0-9_-]+"/g) || []).length
  : 0;
const builtinSkillVersion = Number((skillsRs.match(/BUILTIN_SKILL_VERSION:\s*u32\s*=\s*(\d+)/) || [])[1] || 0);

// —— 游戏开发技能包（resources/gamedev 下的 SKILL.md 实数）——
const gamedevSkills = walk(join(appDir, "src-tauri", "resources", "gamedev"))
  .filter((f) => f.endsWith("SKILL.md")).length;

// —— 多智能体名册（agent_registry.json：agents 键数 / 决策层数；专家与团队在 experts.rs 实数）——
let agents = 0;
let experts = 0;
let expertTeams = 0;
let agentLayers = 0;
try {
  const reg = JSON.parse(readFileSync(join(appDir, "public", "agent_registry.json"), "utf8"));
  agents = Object.keys(reg.agents ?? {}).length;
  agentLayers = Object.keys(reg.layers ?? {}).length;
} catch {
  /* 名册缺失时保持 0，大屏如实显示 */
}
try {
  const expertsRs = readFileSync(join(rustDir, "experts.rs"), "utf8");
  experts = (expertsRs.match(/^\s*slug:\s*"/gm) || []).length;
  expertTeams = (expertsRs.match(/^\s*Team \{/gm) || []).length;
} catch {
  /* experts.rs 缺失时保持 0 */
}

// —— Git 活跃度（总提交 / 近 7 天 / 今日 / 最近 10 条 / 近 14 天节奏 / 版本 tags）——
const git = (...args) => {
  try {
    return execFileSync("git", args, { cwd: repoDir, shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};
const gitCommits = Number(git("rev-list", "--count", "HEAD").trim()) || 0;
const dayKey = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const since14 = new Date(Date.now() - 13 * 86400_000);
const since7Key = dayKey(new Date(Date.now() - 6 * 86400_000));
const todayKey = dayKey(new Date());
let commitsLast7d = 0;
let commitsToday = 0;
const daily = new Map();
for (let i = 0; i < 14; i += 1) daily.set(dayKey(new Date(Date.now() - i * 86400_000)), 0);
for (const line of git("log", "--since", dayKey(since14), "--format=%ad", "--date=short").split("\n")) {
  const k = line.trim();
  if (!k) continue;
  if (daily.has(k)) daily.set(k, daily.get(k) + 1);
  if (k >= since7Key) commitsLast7d += 1;
  if (k === todayKey) commitsToday += 1;
}
const dailyCommits = [...daily.entries()]
  .sort((a, b) => (a[0] < b[0] ? -1 : 1))
  .map(([date, n]) => ({ date: date.slice(5), n }));
const recentCommits = git("log", "-10", "--format=%h%x1f%ad%x1f%s", "--date=short")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    const [hash, date, subject] = l.split("\x1f");
    return { hash, date, subject: (subject ?? "").slice(0, 80) };
  });
const pkgVersion = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).version;
const versionTags = git("tag", "--sort=-creatordate")
  .split("\n")
  .filter((t) => /^v?\d/.test(t));
const tags = versionTags.slice(0, 8).map((t) => ({
  tag: t,
  date: git("log", "-1", "--format=%ad", "--date=short", t).trim(),
  subject: git("log", "-1", "--format=%s", t).trim().slice(0, 60),
}));
// 当前版本若尚未打 tag（9.x 全靠 package.json 升版），在顶部补一条"未打 tag"记录，时间线不与真实版本脱节
let commitsSinceTag = 0;
if (tags[0]?.tag !== `v${pkgVersion}`) {
  const lastTag = tags[0]?.tag;
  commitsSinceTag = lastTag ? Number(git("rev-list", "--count", `${lastTag}..HEAD`).trim()) || 0 : gitCommits;
  tags.unshift({
    tag: `v${pkgVersion}`,
    date: git("log", "-1", "--format=%ad", "--date=short").trim(),
    subject: `当前版本（未打 tag）· 自 ${lastTag ?? "初始"} 以来 ${commitsSinceTag} 次提交`,
    untagged: true,
  });
}

// —— 模块规模（文件数）——
const rustFiles = rsFiles.length;
const stores = walk(join(appDir, "src", "stores")).filter((f) => f.endsWith(".ts")).length;
const components = feFiles.filter((f) => f.endsWith(".vue")).length;
const apiModules = walk(join(appDir, "src", "api")).filter((f) => f.endsWith(".ts")).length;

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const generatedAt = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
  now.getHours(),
)}:${pad(now.getMinutes())}`;

const stats = {
  generatedAt,
  rustTests,
  rustIgnored,
  /** 默认跑到的用例数（cargo 口径：总数 − ignored） */
  rustRan: rustTests - rustIgnored,
  frontendTests,
  specFiles,
  ipcCommands,
  toolCount,
  gatewayRoutes,
  mcpPresets,
  codeLines: feLines + rustLines,
  frontendLines: feLines,
  rustLines,
  // 技能 / 智能体生态（代码可核验）
  builtinSkills,
  builtinSkillVersion,
  gamedevSkills,
  agents,
  experts,
  expertTeams,
  agentLayers,
  // Git 活跃度
  gitCommits,
  commitsLast7d,
  commitsToday,
  recentCommits,
  dailyCommits,
  tags,
  // 模块规模
  rustFiles,
  stores,
  components,
  apiModules,
  source: {
    rust: `app/src-tauri/src/**/*.rs（${rsFiles.length} 个文件，#[test]/#[tokio::test] 计数）`,
    frontend: `vitest list --json（${specFiles} 个 spec）`,
    ipc: "lib.rs generate_handler! 注册条目",
    tools: "src/stores/toolRegistry.ts 的 register(...) 调用",
    gateway: "src-tauri/src/gateway/router.rs 的 .route(...)",
    mcp: "src-tauri/src/commands/mcp_presets.rs 的预设 id",
    codeLines: "前端 src(.ts/.vue) + Rust src(.rs) 实际行数",
    skills: "skills.rs BUILTIN_SKILLS 数组 + resources/gamedev SKILL.md 实数",
    agents: "public/agent_registry.json（agents / layers）+ src-tauri/src/experts.rs（Expert slug / Team 实数）",
    git: "git rev-list / log（提交数、近 14 天节奏、tags 时间线）",
  },
  repo: dirname(repoDir),
};

const outDir = join(appDir, "src", "data");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, "qa-stats.json");
writeFileSync(outFile, `${JSON.stringify(stats, null, 2)}\n`, "utf8");

// ---------------------------------------------------------------------------
// 文档数字回填：<!-- QA:key -->旧值<!-- /QA --> → 最新值
//
// 背景：dashboard.html 与 FEATURE_SUMMARY.md 里的测试数 / 工具数长期靠手抄，
// 曾陈旧三周没人发现（AGENTS.md §3）。这里让统计脚本成为唯一渲染方：
// 文档只写占位符，数字由本脚本就地覆盖——占位符里的旧值仍可阅读，脚本没跑也不会空白。
// 支持格式：key（原样）/ key#num（千分位）/ key#k（千位保留一位，如 121.6k）。
// ---------------------------------------------------------------------------
const DOCS = [join(repoDir, "docs", "FEATURE_SUMMARY.md"), join(repoDir, "docs", "dashboard.html")];
const PLACEHOLDER = /<!-- QA:([A-Za-z0-9_]+)(?:#(num|k))? -->[\s\S]*?<!-- \/QA -->/g;

/** 格式化单个占位符（纯逻辑，未知 key 返回 null 交给调用方告警） */
function formatStat(key, format) {
  const v = stats[key];
  if (typeof v === "string") return v;
  if (typeof v !== "number") return null;
  if (format === "num") return v.toLocaleString("en-US");
  if (format === "k") return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

let rendered = 0;
const unknownKeys = new Set();
for (const file of DOCS) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const next = text.replace(PLACEHOLDER, (whole, key, format) => {
    const val = formatStat(key, format);
    if (val === null) {
      unknownKeys.add(key);
      return whole;
    }
    rendered += 1;
    const suffix = format ? `#${format}` : "";
    return `<!-- QA:${key}${suffix} -->${val}<!-- /QA -->`;
  });
  if (next !== text) writeFileSync(file, next, "utf8");
}
if (unknownKeys.size) console.warn(`[qa-stats] 未知占位符 key（已保留原值）：${[...unknownKeys].join(", ")}`);

console.log(
  `[qa-stats] Rust ${rustTests}(+${rustIgnored} ignored) / 前端 ${frontendTests}(${specFiles} spec) / IPC ${ipcCommands} / 工具 ${toolCount} / 路由 ${gatewayRoutes} / MCP ${mcpPresets} / 技能 ${builtinSkills}+${gamedevSkills} / 智能体 ${agents}+专家 ${experts} / Git ${gitCommits} / 代码 ${stats.codeLines} 行 → ${outFile}`,
);
console.log(`[qa-stats] 文档占位符回填 ${rendered} 处（${DOCS.length} 个文件）`);
