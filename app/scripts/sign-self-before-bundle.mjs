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

const MARK_UNK = "__TAURI_BUNDLE_TYPE_VAR_UNK";
const MARK_NSS = "__TAURI_BUNDLE_TYPE_VAR_NSS";
const raw = fs.readFileSync(exe);
// 当前 Tauri 2 打包链实测：cargo 先把真正的 bundle-type 数组 patch 成 NSS，
// 但 MIME type 表里还有一个更早出现的同形 UNK 字符串；beforeBundleCommand 结束后，
// NSIS 阶段仍会把「第一个剩余 UNK」原位改成 NSS。安装版与 target/release EXE 因此只差 3 字节。
// 这里必须复现最后一个阶段：把第一个剩余 UNK patch 成 NSS 后再签名；不能只检查真正的数组，
// 否则会对 beforeBundle 的原始字节签名，安装版启动时必然验签失败。
const at = raw.indexOf(MARK_UNK);
const patched = Buffer.from(raw);
if (at >= 0) {
  patched.write(MARK_NSS, at, "ascii");
  console.warn(`[sign-self] 已复现 NSIS 最终 patch：首个剩余 UNK -> NSS @${at}`);
} else {
  console.warn("[sign-self] 未发现剩余 UNK，将对当前最终 exe 字节原样签名");
}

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
