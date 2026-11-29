#!/usr/bin/env node
/**
 * 打包前鲁棒校验「自签」（3 字节 bundle-type patch 防线）。
 *
 * 背景：Tauri 在 NSIS 打包阶段可能把 exe 里的 bundle-type 占位符
 *   __TAURI_BUNDLE_TYPE_VAR_UNK -> __TAURI_BUNDLE_TYPE_VAR_NSS 改 3 个字节。
 * 若签名发生在 patch 之前，安装版字节 ≠ 签名字节 → verify_self_integrity()
 * 失败 → 启动 exit(1) 闪退（实测 502ms）。
 *
 * 本脚本做两道防线：
 *   1. 扫描已构建 exe 的 bundle-type 占位符：真实数组必须已是 NSS（Tauri patch 变 no-op）；
 *      仅剩 MIME 表字符串里的 UNK 是安全的（Tauri 不动它）。
 *   2. 用 wte_sign --verify 对已签 exe 验签——确认签名与当前字节一致。
 *      若构建流程还会 patch，这里会提前暴露（verify 用「签名时字节」而非「假设 patch 后字节」，
 *      所以真正能拦住的是「签错文件」；patch 风险靠第 1 道）。
 *
 * 用法:
 *   node scripts/verify-self-signature.mjs            # 自动探测 release 产物
 *   node scripts/verify-self-signature.mjs --exe <路径> --sig <路径>
 *   node scripts/verify-self-signature.mjs --check-only   # 只扫占位符，不跑验签
 *
 * 退出码: 0 = 通过, 1 = 有 FAIL。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const APP = path.join(REPO, "app");
const TAURI = path.join(APP, "src-tauri");
const RELEASE = path.join(TAURI, "target", "release");

const MARK_UNK = "__TAURI_BUNDLE_TYPE_VAR_UNK";
const MARK_NSS = "__TAURI_BUNDLE_TYPE_VAR_NSS";

function parseArgs(argv) {
  const out = { checkOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check-only") out.checkOnly = true;
    else if (a === "--exe") out.exe = argv[++i];
    else if (a === "--sig") out.sig = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

function scanBundleType(raw, rel) {
  const count = (mark) => {
    let n = 0;
    let at = raw.indexOf(mark);
    while (at >= 0) {
      n += 1;
      at = raw.indexOf(mark, at + 1);
    }
    return n;
  };
  const unk = count(MARK_UNK);
  const nss = count(MARK_NSS);
  // 风险判定：真实占位符数组必须已是 NSS（否则 Tauri 打包时还会 patch → 3 字节错位）。
  // 只有 MIME 表字符串里的孤立 UNK 是安全的（Tauri 不动它），但无法区分「数组里那个」与
  // 「MIME 表那个」，所以保守规则：只要 NSS 一个都没有且有 UNK，就视为可能被 patch → 拦截。
  const risky = unk > 0 && nss === 0;
  return { unk, nss, risky };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法:
  node scripts/verify-self-signature.mjs
  node scripts/verify-self-signature.mjs --exe <path> --sig <path>
  node scripts/verify-self-signature.mjs --check-only`);
    process.exit(0);
  }

  const exe =
    args.exe ||
    (process.platform === "win32" ? "web-to-exe.exe" : "web-to-exe");
  const exePath = path.isAbsolute(exe) ? exe : path.join(RELEASE, exe);
  const signer = path.join(RELEASE, process.platform === "win32" ? "wte_sign.exe" : "wte_sign");
  const sig =
    args.sig || path.join(TAURI, "resources", "web-to-exe.sig");

  let failed = false;

  // —— 0. 前置文件存在性 ——
  if (!fs.existsSync(exePath)) {
    console.error(`[FAIL] 未找到已构建主程序: ${exePath}\n       先跑 cargo build --release 再校验。`);
    process.exit(1);
  }
  const raw = fs.readFileSync(exePath);

  // —— 1. bundle-type 占位符扫描（3 字节 patch 防线）——
  const { unk, nss, risky } = scanBundleType(raw, path.basename(exePath));
  if (risky) {
    failed = true;
    console.error(
      `[FAIL] bundle-type 占位符：UNK×${unk}、NSS×${nss}——真实数组仍 UNK，` +
        `Tauri 打包时会 patch 3 字节 → 安装版验签失败闪退。请确认 --bundles nsis 构建先写 NSS。`,
    );
  } else if (nss > 0) {
    console.log(`[PASS] bundle-type：NSS×${nss}（真实数组已就绪，patch 将 no-op）${unk > 0 ? `，MIME 表残留 UNK×${unk}（安全）` : ""}`);
  } else if (unk === 0) {
    console.log(`[WARN] 未发现任何 bundle-type 占位符（可能非 NSIS 构建，跳过 patch 风险判定）`);
  }

  // —— 2. 验签（signature 与当前字节一致）——
  if (!args.checkOnly) {
    if (!fs.existsSync(sig)) {
      failed = true;
      console.error(`[FAIL] 未找到签名文件: ${sig}\n       先跑 sign-self-before-bundle.mjs 或手动 wte_sign 签名。`);
    } else if (!fs.existsSync(signer)) {
      failed = true;
      console.error(`[FAIL] 未找到 wte_sign: ${signer}`);
    } else {
      try {
        const out = execFileSync(signer, ["--verify", exePath, sig], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        console.log(out.trim());
      } catch (e) {
        failed = true;
        const err = (e.stderr || e.stdout || e.message || "").toString().trim();
        console.error(`[FAIL] 验签失败:\n${err}`);
      }
    }
  }

  console.log(failed ? "\n[verify-self] 结论: FAIL（禁止发版）" : "\n[verify-self] 结论: PASS");
  process.exit(failed ? 1 : 0);
}

main();
