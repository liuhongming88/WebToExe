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

// ⚠️ 8.2.x 二次实测修正（上一版"先 patch 再签名"反而签错字节 → 安装版启动 exit(1)）：
//   exe 里 `__TAURI_BUNDLE_TYPE_VAR_` 出现两处：
//   ① MIME type 表里混入的孤立 `__TAURI_BUNDLE_TYPE_VAR_UNK`（后跟 text/css）——只是普通字符串数据，
//      Tauri 的 patch **不会**动它；
//   ② 真正的占位符数组，`--bundles nsis` 构建时 cargo 已写成 NSS，Tauri 再 patch 也是 no-op。
// 上一版把 ① 也改成 NSS 再签名，但打包后的 exe 里 ① 仍是 UNK → 与被签字节差 3 字节，
// `verify_self_integrity()` 失败 → 启动 exit(1)（实测 502ms 闪退）。
//
// 正确做法：**原样对当前 exe 字节签名**（打包流程不会再改这些字节）。
const MARK_UNK = "__TAURI_BUNDLE_TYPE_VAR_UNK";
{
  const raw = fs.readFileSync(exe);
  let hits = 0;
  let at = raw.indexOf(MARK_UNK);
  while (at >= 0) {
    hits += 1;
    at = raw.indexOf(MARK_UNK, at + 1);
  }
  if (hits > 0) {
    console.warn(
      `[sign-self] 提示：exe 内有 ${hits} 处 UNK 占位符（MIME 表字符串），按原样签名`,
    );
  }
}

execFileSync(signer, [key, exe], { stdio: "inherit" });
const rawSig = path.join(releaseDir, "web-to-exe.sig");
if (!fs.existsSync(rawSig)) throw new Error("[sign-self] wte_sign 未生成签名文件");
fs.mkdirSync(resourcesDir, { recursive: true });
fs.copyFileSync(rawSig, sigOut);
console.log(`[sign-self] 已按最终 exe 字节签名 -> ${sigOut}`);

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
