// batch_tool.mjs 冒烟测试：CLI 接受中英文操作名、默认 dry-run、安全兜底
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 当前 spec 的目录：app/tests/ → 仓库根：../../ */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "app", "scripts", "batch_tool.mjs");
const workRoot = path.join(tmpdir(), `wte-batch-${process.pid}`);
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  rmSync(workRoot, { recursive: true, force: true });
}
process.on("exit", cleanup);

function run(args: string[]) {
  try {
    const out = execFileSync("node", [SCRIPT, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 10_000,
    });
    return { code: 0, out };
  } catch (e: any) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
  }
}

describe("batch_tool CLI", () => {
  let dir: string;
  function seed() {
    dir = path.join(workRoot, `seed-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "a.txt"), "foo bar");
    writeFileSync(path.join(dir, "b.log"), "noise");
    writeFileSync(path.join(dir, "c.md"), "# foo");
  }

  it("缺省 = stats，列出全部文件", () => {
    seed();
    const r = run([dir]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/文件总数：3/);
    expect(r.out).toMatch(/\.txt\s+1/);
    expect(r.out).toMatch(/\.log\s+1/);
  });

  it("中文操作名「列出」可用", () => {
    seed();
    const r = run([dir, "列出"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/共 3 个文件/);
  });

  it("「统计」返回扩展名分布", () => {
    seed();
    const r = run([dir, "统计"]);
    expect(r.out).toMatch(/\.txt\s+1/);
    expect(r.out).toMatch(/\.log\s+1/);
    expect(r.out).toMatch(/\.md\s+1/);
  });

  it("「删除」默认 dry-run 不真删", () => {
    seed();
    const before = readdirSync(dir).length;
    const r = run([dir, "删除", ".*\\.log$"]);
    expect(r.out).toMatch(/dry-run/);
    const after = readdirSync(dir).length;
    expect(after).toBe(before, "dry-run 不应改文件数");
  });

  it("「删除 + 真」真删目标文件", () => {
    seed();
    const r = run([dir, "删除", ".*\\.log$", "真"]);
    expect(r.code).toBe(0);
    expect(readdirSync(dir)).not.toContain("b.log");
  });

  it("「重命名 + 真」真改文件", () => {
    seed();
    const r = run([dir, "重命名", "v9", ".bak", "真"]);
    expect(r.code).toBe(0);
    expect(readdirSync(dir)).toContain("v9_a.txt.bak");
    expect(readdirSync(dir)).toContain("v9_c.md.bak");
  });

  it("「复制 + 真」保持相对路径", () => {
    seed();
    const dest = path.join(dir, "copy-out");
    const r = run([dir, "复制", dest, "真"]);
    expect(r.code).toBe(0);
    expect(statSync(path.join(dest, "a.txt")).size).toBeGreaterThan(0);
  });

  it("「替换 + 真」真写回文本", () => {
    seed();
    const r = run([dir, "替换", "foo", "BAZ", "真"]);
    expect(r.code).toBe(0);
    const content = require("node:fs").readFileSync(path.join(dir, "a.txt"), "utf8");
    expect(content).toMatch(/BAZ/);
  });

  it("未知操作名回落到 stats，不报错", () => {
    seed();
    const r = run([dir, "不存在的操作"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/文件总数/);
  });

  it("不存在的目录报 ❌ 并 exit 1", () => {
    const r = run([path.join(dir ?? workRoot, "no-such-dir")]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/目录不存在/);
  });
});
