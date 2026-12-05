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

describe("batch_tool 进阶：回滚 / 归档 / 去重 / 配置驱动", () => {
  function mk(name: string) {
    const d = path.join(workRoot, `adv-${name}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d, { recursive: true });
    return d;
  }

  it("delete --apply 后进回收站，undo 原样恢复", () => {
    const d = mk("undo-del");
    writeFileSync(path.join(d, "keep.txt"), "KEEP");
    writeFileSync(path.join(d, "drop.log"), "DROP");
    const del = run([d, "delete", "\\.log$", "--apply"]);
    expect(del.code).toBe(0);
    expect(readdirSync(d)).not.toContain("drop.log");
    expect(readdirSync(d)).toContain("keep.txt");
    const undo = run([d, "undo"]);
    expect(undo.code).toBe(0);
    expect(undo.out).toMatch(/已回滚/);
    expect(readdirSync(d)).toContain("drop.log");
    expect(require("node:fs").readFileSync(path.join(d, "drop.log"), "utf8")).toBe("DROP");
  });

  it("sed --apply 后 undo 恢复原文", () => {
    const d = mk("undo-sed");
    writeFileSync(path.join(d, "x.md"), "foo foo");
    run([d, "替换", "foo", "BAR", "--apply"]);
    expect(require("node:fs").readFileSync(path.join(d, "x.md"), "utf8")).toBe("BAR BAR");
    run([d, "undo"]);
    expect(require("node:fs").readFileSync(path.join(d, "x.md"), "utf8")).toBe("foo foo");
  });

  it("sort ext 按扩展名归档，undo 复位", () => {
    const d = mk("sort");
    writeFileSync(path.join(d, "one.txt"), "1");
    writeFileSync(path.join(d, "two.md"), "2");
    const r = run([d, "sort", "ext", "--apply"]);
    expect(r.code).toBe(0);
    expect(readdirSync(path.join(d, "txt"))).toContain("one.txt");
    expect(readdirSync(path.join(d, "md"))).toContain("two.md");
    run([d, "undo"]);
    expect(readdirSync(d)).toContain("one.txt");
  });

  it("dedup 按内容去重，保留一份", () => {
    const d = mk("dedup");
    writeFileSync(path.join(d, "a.txt"), "SAME");
    writeFileSync(path.join(d, "b.txt"), "SAME");
    writeFileSync(path.join(d, "c.txt"), "DIFF");
    const r = run([d, "dedup", "--apply"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/重复 1 个/);
    const left = readdirSync(d).filter((f) => f.endsWith(".txt"));
    expect(left.length).toBe(2);
  });

  it("默认跳过 node_modules 噪声目录，--all 才纳入", () => {
    const d = mk("noise");
    writeFileSync(path.join(d, "ok.txt"), "ok");
    mkdirSync(path.join(d, "node_modules"), { recursive: true });
    writeFileSync(path.join(d, "node_modules", "dep.js"), "dep");
    const normal = run([d, "stats"]);
    expect(normal.out).toMatch(/文件总数：1/);
    const all = run([d, "stats", "--all"]);
    expect(all.out).toMatch(/文件总数：2/);
  });

  it("manifest 导出带 SHA-256 的清单", () => {
    const d = mk("manifest");
    writeFileSync(path.join(d, "a.txt"), "hello");
    const out = path.join(d, "list.json");
    const r = run([d, "manifest", out]);
    expect(r.code).toBe(0);
    const data = JSON.parse(require("node:fs").readFileSync(out, "utf8"));
    expect(data.count).toBe(1);
    expect(data.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("配置驱动 rules.json 顺序执行多步", () => {
    const d = mk("config");
    writeFileSync(path.join(d, "a.txt"), "foo");
    writeFileSync(path.join(d, "b.txt"), "foo");
    const rules = path.join(d, "rules.json");
    writeFileSync(rules, JSON.stringify({
      root: ".",
      dryRun: false,
      steps: [
        { op: "sed", args: ["foo", "BAR", "\\.txt$"] },
        { op: "rename", args: ["v2", ""] },
      ],
    }));
    const r = run(["--config", rules]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/配置驱动/);
    expect(readdirSync(d)).toContain("v2_a.txt");
    expect(readdirSync(d)).toContain("v2_b.txt");
    expect(require("node:fs").readFileSync(path.join(d, "v2_a.txt"), "utf8")).toBe("BAR");
  });
});
