#!/usr/bin/env node
// 发版链路：把仓库里四处 latest.json 收敛成同一份，并确保签名与「当前安装包 .sig」一致。
//
// 背景：此前 r8/r9/r10 反复出现「新包 + 旧签名 / 四处 latest.json 各说各话」。
// 应用内更新只看 latest.json 里的 signature，一旦它和实际上传的 exe 不一致，更新必然验签失败。
// 本脚本不负责上传（按约定不 push），只负责把本地发版元数据对齐到同一事实。
//
// 用法：
//   node app/scripts/sync-latest.mjs             # 只检查（默认）：报告四处漂移，有漂移退出码 1
//   node app/scripts/sync-latest.mjs --apply     # 用当前安装包 .sig 重写四处 latest.json
//     --notes "V9.2 本轮说明"   自定义 notes（默认沿用仓库根 latest.json 的 notes）
//     --version 9.2.0           覆盖版本（默认读 tauri.conf.json）
//     --url https://...         覆盖下载地址（默认 Gitee v<version> 直链）
//     --pub-date 2026-12-06T00:00:00Z  覆盖发布时间（默认 now）
//
// 纯函数（manifestFor / diffManifest / locateSig）导出，供单测直接 import。

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 仓库内所有需要保持一致的 latest.json（相对仓库根） */
export const LATEST_PATHS = [
  "latest.json",
  "updater/latest.json",
  "app/src-tauri/updater/latest.json",
  "app/src-tauri/bundle/latest.json",
];

/** 构造一份标准 latest.json 对象 */
export function manifestFor({ version, notes, pubDate, signature, url }) {
  return {
    version,
    notes,
    pub_date: pubDate,
    platforms: {
      "windows-x86_64": { signature, url },
    },
  };
}

/** 从 tauri.conf.json 读 productName / version */
export function readVersionConf(repo) {
  const conf = JSON.parse(readFileSync(resolve(repo, "app/src-tauri/tauri.conf.json"), "utf8"));
  return { product: conf.productName, version: conf.version };
}

/** 定位本次安装包与 .sig，返回签名字符串（缺失时为 null） */
export function locateSig(repo, product, version) {
  const exe = resolve(
    repo,
    "app/src-tauri/target/release/bundle/nsis",
    `${product}_${version}_x64-setup.exe`,
  );
  const sig = `${exe}.sig`;
  if (!existsSync(sig)) return { exe, sig, signature: null };
  return { exe, sig, signature: readFileSync(sig, "utf8").trim() };
}

export function defaultUrl(version) {
  return `https://gitee.com/WebToExe/WebToExeLhm/releases/download/v${version}/WebToExeLhm_${version}_x64-setup.exe`;
}

/**
 * 比较磁盘上的 latest.json 与期望 manifest。
 * expected 中为 null / undefined 的字段跳过比较（用于 --check 不把「当前时间」当漂移）。
 */
export function diffManifest(current, expected) {
  if (!current || typeof current !== "object") return ["不是合法 JSON 对象"];
  const diffs = [];
  if (expected.version != null && current.version !== expected.version) {
    diffs.push(`version ${current.version} → ${expected.version}`);
  }
  if (expected.notes != null && current.notes !== expected.notes) {
    diffs.push("notes 与基准不一致");
  }
  if (expected.pub_date != null && current.pub_date !== expected.pub_date) {
    diffs.push(`pub_date ${current.pub_date} → ${expected.pub_date}`);
  }
  const cur = current.platforms?.["windows-x86_64"];
  const exp = expected.platforms["windows-x86_64"];
  if (!cur) {
    diffs.push("缺少 windows-x86_64");
  } else {
    if (exp.signature != null && cur.signature !== exp.signature) {
      diffs.push("signature 与当前 .sig 不一致");
    }
    if (exp.url != null && cur.url !== exp.url) {
      diffs.push(`url ${cur.url} → ${exp.url}`);
    }
  }
  return diffs;
}

function parseArgs(argv) {
  const out = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--notes") out.notes = argv[++i];
    else if (a === "--version") out.version = argv[++i];
    else if (a === "--url") out.url = argv[++i];
    else if (a === "--pub-date") out.pubDate = argv[++i];
  }
  return out;
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const args = parseArgs(process.argv.slice(2));
  const { product, version: confVersion } = readVersionConf(repo);
  const version = args.version || confVersion;

  // 基准 notes：显式传入 > 仓库根 latest.json > 通用文案
  const rootManifest = readJsonSafe(resolve(repo, "latest.json"));
  const notes = args.notes ?? rootManifest?.notes ?? `WebToExeLhm V${version} 补丁版`;

  const { signature } = locateSig(repo, product, version);
  if (!signature && args.apply) {
    console.error(
      `[sync-latest] 找不到 ${product}_${version}_x64-setup.exe.sig；` +
        "请先跑 build-release.ps1 生成安装包与签名，再 --apply。",
    );
    return 2;
  }

  const expected = manifestFor({
    version,
    notes,
    // check 模式下不拿「当前时间」去和磁盘比，避免每次都报 pub_date 漂移
    pubDate: args.apply ? (args.pubDate ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z")) : null,
    signature,
    url: args.url ?? defaultUrl(version),
  });

  let drift = 0;
  for (const rel of LATEST_PATHS) {
    const path = resolve(repo, rel);
    const current = readJsonSafe(path);
    const diffs = diffManifest(current, expected);
    if (diffs.length) {
      drift += 1;
      console.log(`[sync-latest] ✗ ${rel}: ${diffs.join("；")}`);
    } else {
      console.log(`[sync-latest] ✓ ${rel}`);
    }
  }

  if (args.apply) {
    const body = `${JSON.stringify(expected, null, 2)}\n`;
    for (const rel of LATEST_PATHS) writeFileSync(resolve(repo, rel), body, "utf8");
    console.log(`[sync-latest] 已写入 ${LATEST_PATHS.length} 处 latest.json（version=${version}，已对齐当前 .sig）`);
    return 0;
  }

  if (!signature) {
    console.log(`[sync-latest] ⚠ 未找到 ${version} 的安装包 .sig，本次无法校验签名一致性`);
  }
  if (drift) {
    console.log(`[sync-latest] 检测到 ${drift} 处漂移；确认要发版时用 --apply 收敛`);
    return 1;
  }
  console.log("[sync-latest] 四处 latest.json 全部一致");
  return 0;
}

// 仅直接运行时执行 main（被单测 import 时跳过）
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e);
      process.exit(2);
    });
}
