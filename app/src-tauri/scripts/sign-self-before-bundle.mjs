// 打包前自签名（tauri.conf.json 的 beforeBundleCommand 钩子）
//
// 背景：release 版启动会走 gateway::integrity::verify_self_integrity()，
// 找不到与自身二进制匹配的 `.sig` 就 std::process::exit(1)（且发生在日志初始化之前，
// 表现为「双击没反应 / 进程秒退且零日志」）。所以签名必须和 **本次刚构建出来的 exe** 同批。
//
// 曾经的坑（2026-11-17 20:27 包）：本钩子文件缺失，打包时跳过自签名，
// target/release/web-to-exe.exe 之后又被手工 `cargo build --release` 重链，
// 而 web-to-exe.sig 还是旧的 → 装完必闪退。
//
// 本脚本职责：
//   1. 对 target/release/web-to-exe.exe 用 minisign prehashed 私钥重新签名
//   2. 把新 sig 覆盖到 src-tauri/resources/web-to-exe.sig（打进安装包的 resources/）
//   3. 校验 sig 时间不早于 exe，任何一步失败都非零退出（宁可打不出包，也不出错包）

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, ".."); // app/src-tauri
const exe = path.join(root, "target", "release", "web-to-exe.exe");
const sigOut = path.join(root, "target", "release", "web-to-exe.sig");
const sigResource = path.join(root, "resources", "web-to-exe.sig");

function fail(msg) {
  console.error(`[sign-self] ✗ ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(exe)) fail(`找不到主程序：${exe}`);

const home = process.env.USERPROFILE || process.env.HOME || "";
const key = path.join(home, ".tauri", "webtoexe-nopass.key");
if (!fs.existsSync(key)) fail(`找不到签名私钥：${key}`);

const cargoCandidates = [
  path.join(home, ".cargo", "bin", "cargo.exe"),
  "cargo",
];
let cargo = null;
for (const c of cargoCandidates) {
  if (c === "cargo" || fs.existsSync(c)) { cargo = c; break; }
}
if (!cargo) fail("找不到 cargo（请把 %USERPROFILE%\\.cargo\\bin 加进 PATH）");

// wte_sign 只重新链接 bin，不会重链 web-to-exe.exe（避免自我打脸）
try {
  execFileSync(cargo, ["run", "--quiet", "--release", "--bin", "wte_sign", "--", key, exe], {
    cwd: root,
    stdio: "inherit",
  });
} catch (e) {
  fail(`wte_sign 执行失败：${e && e.message ? e.message : e}`);
}

if (!fs.existsSync(sigOut)) fail(`签名产物不存在：${sigOut}`);

const exeTime = fs.statSync(exe).mtimeMs;
const sigTime = fs.statSync(sigOut).mtimeMs;
if (sigTime + 1000 < exeTime) {
  fail(`签名比二进制旧：exe=${new Date(exeTime).toISOString()} sig=${new Date(sigTime).toISOString()}`);
}

fs.mkdirSync(path.dirname(sigResource), { recursive: true });
fs.copyFileSync(sigOut, sigResource);

const resTime = fs.statSync(sigResource).mtimeMs;
if (resTime + 1000 < exeTime) fail("resources/web-to-exe.sig 复制后仍比 exe 旧");

console.log(`[sign-self] ✓ 已签名 ${path.basename(exe)} → resources/web-to-exe.sig（同批 ${new Date(sigTime).toLocaleString()}）`);
