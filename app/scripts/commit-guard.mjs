#!/usr/bin/env node
// 多会话并发提交守卫 CLI（判定逻辑在 commit-guard-lib.mjs，纯函数可单测）。
//
// 用法（在仓库任意目录）：
//   node app/scripts/commit-guard.mjs claim [文件...]   # 声明本会话的在途文件（不填=当前所有未提交改动）
//   node app/scripts/commit-guard.mjs check [--allow-large] [--allow-unclaimed]
//   node app/scripts/commit-guard.mjs status            # 看各会话声明
//   node app/scripts/commit-guard.mjs release           # 撤销本会话声明
//   node app/scripts/commit-guard.mjs install           # 装 pre-commit 钩子（幂等）
//
// 会话 id 取环境变量 WTE_SESSION_ID（缺省 fallback 到 TRAE_SESSION_ID / "default"）：
// 多个会话并行时必须各自设置，否则退化成「同一个会话」，跨会话检查失效。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectForeignFiles, evaluateCommit } from "./commit-guard-lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLAIMS = resolve(ROOT, ".workbuddy/session/claims.json");
const SESSION_ID =
  process.env.WTE_SESSION_ID || process.env.TRAE_SESSION_ID || "default";

/** 跑 git 并返回 stdout（失败返回空串：守卫不能用 git 报错阻断提交） */
function git(args) {
  try {
    return execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });
  } catch {
    return "";
  }
}

function loadClaims() {
  try {
    return JSON.parse(readFileSync(CLAIMS, "utf8"));
  } catch {
    return {};
  }
}

function saveClaims(claims) {
  mkdirSync(dirname(CLAIMS), { recursive: true });
  writeFileSync(CLAIMS, JSON.stringify(claims, null, 2), "utf8");
}

/** 当前所有未提交改动（含未跟踪文件），仓库相对路径 */
function dirtyFiles() {
  return git(["status", "--porcelain", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const path = row.slice(3).trim();
      // 重命名行形如 "R  old -> new"，取新路径
      return path.includes(" -> ") ? path.split(" -> ")[1] : path;
    });
}

function stagedFiles() {
  return git(["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean);
}

/** 暂存区变更行数（新增 + 删除；二进制行的 "-" 记为 0） */
function stagedLines() {
  let total = 0;
  for (const row of git(["diff", "--cached", "--numstat"]).split(/\r?\n/)) {
    if (!row.trim()) continue;
    const [add, del] = row.split("\t");
    total += (Number(add) || 0) + (Number(del) || 0);
  }
  return total;
}

function cmdClaim(argv) {
  const listed = argv.filter((a) => !a.startsWith("--"));
  const files = listed.length ? listed.map(normalize) : dirtyFiles().map(normalize);
  const claims = loadClaims();
  claims[SESSION_ID] = { files, at: new Date().toISOString(), pid: process.pid };
  saveClaims(claims);
  console.log(`[commit-guard] 会话 ${SESSION_ID} 声明了 ${files.length} 个在途文件`);
  for (const f of files) console.log(`  - ${f}`);
}

function normalize(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function cmdCheck(argv) {
  const allowLarge = argv.includes("--allow-large");
  const allowUnclaimed = argv.includes("--allow-unclaimed");
  const staged = stagedFiles();
  const claims = loadClaims();
  const mine = claims[SESSION_ID]?.files ?? [];
  const foreign = collectForeignFiles(staged, claims, SESSION_ID);
  const verdict = evaluateCommit({
    stagedFiles: staged,
    stagedLines: stagedLines(),
    myFiles: mine,
    foreignFiles: foreign,
    allowLarge,
    allowUnclaimed,
  });
  const tag = verdict.level === "block" ? "拦截" : verdict.level === "warn" ? "警告" : "通过";
  console.log(`[commit-guard] ${tag}（会话 ${SESSION_ID}，${staged.length} 个暂存文件）`);
  for (const r of verdict.reasons) console.log(`  - ${r}`);
  if (verdict.level === "block") {
    console.log("  → 处理方式：显式 git add 自己的文件；别人在途的文件先从暂存区撤出（git restore --staged <file>）");
    process.exit(1);
  }
}

function cmdStatus() {
  const claims = loadClaims();
  const ids = Object.keys(claims);
  if (!ids.length) {
    console.log("[commit-guard] 暂无会话声明（跳过跨会话检查）");
    return;
  }
  for (const id of ids) {
    const e = claims[id];
    const mark = id === SESSION_ID ? "*" : " ";
    console.log(`${mark} ${id}  申明 ${e.files?.length ?? 0} 个文件  @${e.at ?? "?"}`);
  }
}

function cmdRelease() {
  const claims = loadClaims();
  if (!claims[SESSION_ID]) {
    console.log(`[commit-guard] 会话 ${SESSION_ID} 无声明`);
    return;
  }
  delete claims[SESSION_ID];
  saveClaims(claims);
  console.log(`[commit-guard] 已撤销会话 ${SESSION_ID} 的声明`);
}

function cmdInstall() {
  const hookDir = resolve(ROOT, ".git/hooks");
  if (!existsSync(hookDir)) {
    console.error("[commit-guard] 找不到 .git/hooks，当前目录不是 git 仓库？");
    process.exit(1);
  }
  const hook = resolve(hookDir, "pre-commit");
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes("commit-guard")) {
    console.error("[commit-guard] 已存在非本工具的 pre-commit 钩子，未覆盖；请人工合并");
    process.exit(1);
  }
  const body = [
    "#!/bin/sh",
    "# 由 app/scripts/commit-guard.mjs install 生成（多会话并发提交守卫）",
    "command -v node >/dev/null 2>&1 || { echo '[commit-guard] 未找到 node，跳过'; exit 0; }",
    'node "$(git rev-parse --show-toplevel)/app/scripts/commit-guard.mjs" check || exit 1',
    "",
  ].join("\n");
  writeFileSync(hook, body, "utf8");
  console.log(`[commit-guard] 已安装 pre-commit 钩子：${hook}`);
}

const [mode = "check", ...rest] = process.argv.slice(2);
switch (mode) {
  case "claim":
    cmdClaim(rest);
    break;
  case "check":
    cmdCheck(rest);
    break;
  case "status":
    cmdStatus();
    break;
  case "release":
    cmdRelease();
    break;
  case "install":
    cmdInstall();
    break;
  default:
    console.error(`[commit-guard] 未知命令：${mode}（可用：claim / check / status / release / install）`);
    process.exit(2);
}
