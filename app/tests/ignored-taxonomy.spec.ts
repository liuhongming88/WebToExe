// #[ignore] 分类标签门禁：42+ 个手动用例必须写明「为什么不能默认跑」。
//
// 没有标签时，谁也不知道一个 ignored 用例是「要联网」「要真机软件」还是「早就 stale 该删」，
// 结果就是全部永久跳过、无人复核。标签同时也是 app/scripts/run_ignored.ps1 的分类依据。
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_TAURI = resolve(__dirname, "../src-tauri/src");
/** 允许的分类（新增分类要同步 run_ignored.ps1 的 ValidateSet 与 AGENTS.md） */
const CATEGORIES = ["requires-net", "requires-toolchain", "requires-local-ui", "manual-probe", "stale"];
const TAGGED = new RegExp(`^\\s*#\\[ignore = "(${CATEGORIES.join("|")}): .+"\\]$`);

function rustFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, e.name);
    if (e.isDirectory()) out.push(...rustFiles(p));
    else if (e.name.endsWith(".rs")) out.push(p);
  }
  return out;
}

describe("#[ignore] 分类标签", () => {
  const offenders: string[] = [];
  for (const file of rustFiles(SRC_TAURI)) {
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (!/^\s*#\[ignore/.test(line)) return;
        if (TAGGED.test(line)) return;
        offenders.push(`${file.replace(SRC_TAURI, "src-tauri/src").replace(/\\/g, "/")}:${i + 1} ${line.trim()}`);
      });
  }

  it("每条 #[ignore] 都带分类前缀（requires-net / requires-toolchain / requires-local-ui / manual-probe / stale）", () => {
    expect(offenders, `以下 #[ignore] 缺少分类标签：\n${offenders.join("\n")}`).toEqual([]);
  });
});
