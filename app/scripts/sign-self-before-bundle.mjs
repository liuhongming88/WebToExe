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
// ⚠️ 8.1.2 实测：exe 里出现「两处」bundle-type 字样——
//   ① MIME type 表里混入的一个孤立 __TAURI_BUNDLE_TYPE_VAR_UNK（后跟 text/css，**不是占位符**）；
//   ② 真正的 bundle-type 占位符数组（__TAURI_BUNDLE_TYPE_VAR_RPM/APP/MSI 相邻，
//      后跟 {NSS|UNK}）。
// 旧逻辑 indexOf(MARK_UNK) 会错抓到 ①（更靠前），且把「cargo 已产出 NSS」误当成 UNK，
// 导致签名对象 ≠ 实际打包字节 → 安装版验签失败闪退。
//
// 正确做法：用 __TAURI_BUNDLE_TYPE_VAR_MSI（只在真数组里出现，MIME 表没有）定位占位符数组，
// 再判断数组里是 NSS（cargo 已 patch → 原样签名）还是 UNK（未 patch → 手动 patch 成 NSS）。
const MSI = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_MSI", "ascii");
const msiAt = raw.indexOf(MSI);
if (msiAt < 0) throw new Error("[sign-self] exe 里找不到 bundle-type 占位符数组（缺 MSI 标记），无法确定最终字节");
// 数组内：MSI 之后紧邻的就是 {NSS|UNK}（各 27 字节）
const region = raw.subarray(msiAt, msiAt + 80).toString("ascii");
const regionHasNss = region.includes(MARK_NSS);
const regionHasUnk = region.includes(MARK_UNK);
let at = -1;
if (regionHasNss) {
  // cargo 构建已把占位符替换成 NSS（Tauri 的 "Patching ... bundle type: nsis" 是幂等确认）：
  // 安装版字节 = 当前 raw 字节，无需任何 patch，直接原样签名。
  console.warn("[sign-self] 检测到 bundle-type 占位符已是 NSS（cargo 已 patch），将对 exe 原样签名");
} else if (regionHasUnk) {
  at = msiAt + region.indexOf(MARK_UNK);
  console.warn(`[sign-self] 检测到 bundle-type 占位符为 UNK（未 patch），将手动 patch 成 NSS @${at}`);
} else {
  throw new Error("[sign-self] 占位符数组里既无 NSS 也无 UNK，无法确定最终字节");
}

// at >= 0：占位符仍是 UNK，手动 patch 成 NSS（安装版字节）；at === -1：cargo 已产出 NSS，原样签名。
const patched = Buffer.from(raw);
if (at >= 0) {
  patched.write(MARK_NSS, at, "ascii");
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
