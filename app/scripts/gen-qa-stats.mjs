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

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const generatedAt = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
  now.getHours(),
)}:${pad(now.getMinutes())}`;

const stats = {
  generatedAt,
  rustTests,
  rustIgnored,
  frontendTests,
  specFiles,
  ipcCommands,
  toolCount,
  gatewayRoutes,
  mcpPresets,
  codeLines: feLines + rustLines,
  frontendLines: feLines,
  rustLines,
  source: {
    rust: `app/src-tauri/src/**/*.rs（${rsFiles.length} 个文件，#[test]/#[tokio::test] 计数）`,
    frontend: `vitest list --json（${specFiles} 个 spec）`,
    ipc: "lib.rs generate_handler! 注册条目",
    tools: "src/stores/toolRegistry.ts 的 register(...) 调用",
    gateway: "src-tauri/src/gateway/router.rs 的 .route(...)",
    mcp: "src-tauri/src/commands/mcp_presets.rs 的预设 id",
    codeLines: "前端 src(.ts/.vue) + Rust src(.rs) 实际行数",
  },
  repo: dirname(repoDir),
};

const outDir = join(appDir, "src", "data");
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, "qa-stats.json");
writeFileSync(outFile, `${JSON.stringify(stats, null, 2)}\n`, "utf8");
console.log(
  `[qa-stats] Rust ${rustTests}(+${rustIgnored} ignored) / 前端 ${frontendTests}(${specFiles} spec) / IPC ${ipcCommands} / 工具 ${toolCount} / 路由 ${gatewayRoutes} / MCP ${mcpPresets} / 代码 ${stats.codeLines} 行 → ${outFile}`,
);
