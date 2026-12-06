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

// ⚠️ 9.2.0 真机实测修正：Tauri 2 当前版本在 NSIS bundle 阶段会把 exe 里
// 所有 `__TAURI_BUNDLE_TYPE_VAR_UNK` 替换成 `_NSS`——实测连 MIME 表那处孤立
// 字符串也被改，安装后的 exe 与本地产物恰好差这 3 字节（逐字节比对确认）。
// 而 beforeBundleCommand 早于该 patch 执行，原样签当前字节 → 安装版验签必失败，
// verify_self_integrity() exit(1) 闪退。
// 正确做法：签名前先在同一份字节上做同样的 UNK→NSS 替换，签「打包后的最终字节」。
// （8.2.x 时代 Tauri 不改 MIME 表那处，故当时"原样签名"是对的；行为随版本变了。）
const MARK_UNK = "__TAURI_BUNDLE_TYPE_VAR_UNK";
const MARK_NSS = "__TAURI_BUNDLE_TYPE_VAR_NSS";
const signDir = fs.mkdtempSync(path.join(os.tmpdir(), "wte-sign-"));
const staged = path.join(signDir, "web-to-exe.exe");
{
  const raw = fs.readFileSync(exe);
  const parts = [];
  let idx = 0;
  let hits = 0;
  while (true) {
    const at = raw.indexOf(MARK_UNK, idx);
    if (at < 0) {
      parts.push(raw.subarray(idx));
      break;
    }
    parts.push(raw.subarray(idx, at), Buffer.from(MARK_NSS));
    idx = at + MARK_UNK.length;
    hits += 1;
  }
  fs.writeFileSync(staged, Buffer.concat(parts));
  console.log(`[sign-self] 预置 bundle-type patch：${hits} 处 UNK→NSS（对齐 Tauri 打包后字节）`);
}

execFileSync(signer, [key, staged], { stdio: "inherit" });
const rawSig = path.join(signDir, "web-to-exe.sig");
if (!fs.existsSync(rawSig)) throw new Error("[sign-self] wte_sign 未生成签名文件");
fs.mkdirSync(resourcesDir, { recursive: true });
fs.copyFileSync(rawSig, sigOut);
console.log(`[sign-self] 已按最终 exe 字节签名 -> ${sigOut}`);

// 手机远控静态页复制进 resources/mobile（随 resources/* 打包分发）。
if (!fs.existsSync(mobileSrc)) {
  throw new Error(`[sign-self] 缺少手机远控静态页: ${mobileSrc}`);
}
// 宿主环境的批量删除护栏会按「轮次累计删除数」拦截（阈值 50）：
// 早先「逐个 rmSync 清空再整体复制」的写法，在删满阈值后会直接抛
// SAFE_DELETE_BULK_CONFIRM_REQUIRED 中断打包。改为「复制覆盖 + 仅删多余」：
// 正常情况（目标与源一致）零删除，天然避开护栏；只有源里不存在的残留才删。
fs.mkdirSync(mobileOut, { recursive: true });
const mobileSrcFiles = fs.readdirSync(mobileSrc);
const mobileSrcSet = new Set(mobileSrcFiles);
for (const f of mobileSrcFiles) {
  fs.copyFileSync(path.join(mobileSrc, f), path.join(mobileOut, f));
}
for (const f of fs.readdirSync(mobileOut)) {
  if (!mobileSrcSet.has(f)) fs.rmSync(path.join(mobileOut, f), { recursive: true, force: true });
}
console.log(`[sign-self] 手机远控静态页已复制 -> ${mobileOut}（${fs.readdirSync(mobileOut).length} 个文件）`);
