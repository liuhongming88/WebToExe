// 打包前为「自身完整性校验」生成主程序签名。
//
// 背景：Tauri 在 NSIS 打包阶段会把 exe 里预留的占位符
//   __TAURI_BUNDLE_TYPE_VAR_UNK  ->  __TAURI_BUNDLE_TYPE_VAR_NSS
// 改掉 3 个字节（实测唯一的 bundle-type patch）。所以直接对
// target/release/web-to-exe.exe 签名，安装后的 exe 会验签失败并闪退。
//
// 做法：在 beforeBundleCommand 里先按同样规则算出「最终 exe 字节」，
// 用 wte_sign 对该字节流签出 .sig，再放进 resources/ 随包分发。
// 运行时 gateway::integrity::verify_self_integrity() 验签即通过。
//
// 私钥默认取 ~/.tauri/webtoexe-nopass.key，可用 WTE_SIGN_KEY 覆盖。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = path.join(appDir, "src-tauri");
const releaseDir = path.join(tauriDir, "target", "release");
const exe = path.join(releaseDir, "web-to-exe.exe");
const signer = path.join(releaseDir, "wte_sign.exe");
const key = process.env.WTE_SIGN_KEY || path.join(os.homedir(), ".tauri", "webtoexe-nopass.key");
const resourcesDir = path.join(tauriDir, "resources");
const sigOut = path.join(resourcesDir, "web-to-exe.sig");
// 手机远控静态页（P4/P5）：打包版必须随资源分发，否则安装到其他机器后
// /v1/mobile 因 CARGO_MANIFEST_DIR 硬编码路径不存在而 404（手机端"看似没并入"）。
const mobileSrc = path.join(appDir, "public", "mobile");
const mobileOut = path.join(resourcesDir, "mobile");

for (const [label, p] of [["主程序", exe], ["签名工具", signer], ["私钥", key]]) {
  if (!fs.existsSync(p)) throw new Error(`[sign-self] 缺少${label}: ${p}`);
}

// ⚠️ 8.2.0 实测修正（原逻辑签错字节 → 安装版启动 exit(1)）：
//   exe 里 `__TAURI_BUNDLE_TYPE_VAR_` 一共出现 6 处，其中：
//   ① MIME type 表里混入的孤立 `__TAURI_BUNDLE_TYPE_VAR_UNK`（后跟 text/css）——**Tauri 的 NSIS patch 改的就是这一处**；
//   ② 真正的占位符数组（`_RPM/_APP/_MSI...` 相邻），cargo 构建时已写成 NSS。
// 旧逻辑用 MSI 锚定 → 看到数组里是 NSS 就"原样签名"，但 NSIS 随后仍把 ① 的 UNK 改成 NSS，
// 最终 exe 与被签字节差 3 字节，`verify_self_integrity()` 失败 → 启动 exit(1)。
//
// 正确做法：**自己先把 exe 里所有 UNK 占位符 patch 成 NSS，再对这份字节签名**。
// Tauri 之后再做同样的 patch 就是幂等 no-op，安装版字节与被签字节完全一致。
const MARK_UNK = "__TAURI_BUNDLE_TYPE_VAR_UNK";
const MARK_NSS = "__TAURI_BUNDLE_TYPE_VAR_NSS";
const raw = fs.readFileSync(exe);

const unkAt = [];
let at = raw.indexOf(MARK_UNK);
while (at >= 0) {
  unkAt.push(at);
  at = raw.indexOf(MARK_UNK, at + 1);
}
if (unkAt.length === 0) {
  console.warn("[sign-self] exe 里已无 UNK 占位符（全部 NSS），直接对当前字节签名");
} else {
  console.warn(`[sign-self] 检出 ${unkAt.length} 处 UNK 占位符 @${unkAt.join(",")}，先自行 patch 成 NSS 再签名`);
}

// 与 Tauri 的 NSIS patch 等价：所有 UNK → NSS（exe 内字节等长替换，长度不变）
const patched = Buffer.from(raw);
for (const p of unkAt) patched.write(MARK_NSS, p, "ascii");

const tmpExe = path.join(releaseDir, "wte-self-sign-tmp.exe");
const tmpSig = path.join(releaseDir, "wte-self-sign-tmp.sig");
fs.writeFileSync(tmpExe, patched);
try {
  execFileSync(signer, [key, tmpExe], { stdio: "inherit" });
  if (!fs.existsSync(tmpSig)) throw new Error("[sign-self] wte_sign 未生成签名文件");
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.copyFileSync(tmpSig, sigOut);
  console.log(`[sign-self] 已按最终 exe 字节签名 -> ${sigOut}`);
} finally {
  for (const p of [tmpExe, tmpSig]) {
    try { fs.rmSync(p); } catch { /* 忽略清理失败 */ }
  }
}

// 手机远控静态页复制进 resources/mobile（随 resources/* 打包分发）。
if (!fs.existsSync(mobileSrc)) {
  throw new Error(`[sign-self] 缺少手机远控静态页: ${mobileSrc}`);
}
fs.rmSync(mobileOut, { recursive: true, force: true });
fs.mkdirSync(mobileOut, { recursive: true });
for (const f of fs.readdirSync(mobileSrc)) {
  fs.copyFileSync(path.join(mobileSrc, f), path.join(mobileOut, f));
}
console.log(`[sign-self] 手机远控静态页已复制 -> ${mobileOut}（${fs.readdirSync(mobileOut).length} 个文件）`);
