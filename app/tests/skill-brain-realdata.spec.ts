// @vitest-environment node
// V9.6 技能大脑 · 真实本机数据演示：读 %APPDATA%/WebToExeLhm/skills 下真实 gamedev/eng
// SKILL.md，用 TS 侧真实 scoreSkill/pickWinner 打分，看大脑对几条需求会选什么。
//
// 说明：这是「真实语料回归」演示，不是单元测试——Rust 侧 parse_skill_frontmatter_meta
// 已被 skill_brain.rs 的真实数据单测锁住（description 不再是 `>`）；这里验证的是
// 「真实描述 → TS 打分 → 选优」整条链能命中正确技能。数据缺失时跳过（环境依赖型）。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pickWinner, scoreSkill, toCandidate, type BrainCandidate } from "../src/utils/skillBrain";

const BASE = join(process.env.APPDATA ?? "", "WebToExeLhm", "skills");

/** 极简 frontmatter 抽取（与 Rust parse_skill_frontmatter_meta 同口径：单行 + `>`/`|` 块标量） */
function frontmatter(body: string): { name: string; description: string } {
  const out = { name: "", description: "" };
  const lines = body.split(/\r?\n/);
  let inFront = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---") {
      if (!inFront) inFront = true;
      else break;
      continue;
    }
    if (!inFront) continue;
    const m = t.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const raw = m[2];
    if ((raw === ">" || raw === "|-" || raw === ">-") && (key === "description" || key === "name")) {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const nl = lines[j];
        if (nl.trim() === "" || nl.startsWith(" ") || nl.startsWith("\t")) {
          block.push(nl.trim());
          i = j;
        } else break;
      }
      if (key === "description" && !out.description) out.description = block.join(" ").trim();
      if (key === "name" && !out.name) out.name = block.join(" ").trim();
      continue;
    }
    const val = raw.trim().replace(/^["']|["']$/g, "");
    if (key === "name" && !out.name) out.name = val;
    if (key === "description" && !out.description) out.description = val;
  }
  return out;
}

function readSubSkills(repo: string): BrainCandidate[] {
  const dir = join(BASE, repo);
  if (!existsSync(dir)) return [];
  const out: BrainCandidate[] = [];
  for (const id of readdirSync(dir, { withFileTypes: true })) {
    if (!id.isDirectory()) continue;
    const md = join(dir, id.name, "SKILL.md");
    if (!existsSync(md)) continue;
    const { name, description } = frontmatter(readFileSync(md, "utf8"));
    out.push(toCandidate({ id: id.name, repo, source: "sub", title: name || id.name, description }, ""));
  }
  return out;
}

function topFor(req: string, pool: BrainCandidate[]): BrainCandidate[] {
  return pool
    .map((c) => ({ ...c, score: scoreSkill(req, { name: c.id, title: c.title, description: c.description }) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

describe("技能大脑 · 真实 gamedev/eng 语料", () => {
  const gamedev = readSubSkills("gamedev");
  const eng = readSubSkills("eng");
  const have = gamedev.length > 0 || eng.length > 0;
  const pool = [...gamedev, ...eng];

  it("本机已落盘子技能仓库（无数据则跳过）", () => {
    if (!have) {
      console.warn("[SKIP] %APPDATA%/WebToExeLhm/skills 无子技能仓库，跳过真实语料演示");
      return;
    }
    expect(gamedev.length).toBeGreaterThan(0);
  });

  it("Godot 2D 角色移动与平台跳跃 → 命中 godot 子技能", () => {
    if (!have) return;
    const req = "Godot 2D 角色移动与平台跳跃";
    const top = topFor(req, pool);
    console.log(`[${req}] 候选：`, top.map((c) => `${c.id}(${c.score})`).join("  "));
    expect(top[0].id).toContain("godot");
    expect(top[0].score).toBeGreaterThanOrEqual(40);
  });

  it("Unity 3D 角色动画 → 命中 unity 子技能", () => {
    if (!have) return;
    const req = "Unity 3D 角色动画";
    const top = topFor(req, pool);
    console.log(`[${req}] 候选：`, top.map((c) => `${c.id}(${c.score})`).join("  "));
    expect(top[0].id).toContain("unity");
  });

  it("代码审查 → 命中 eng/code-review 子技能", () => {
    if (!have) return;
    const req = "代码审查";
    const top = topFor(req, pool);
    console.log(`[${req}] 候选：`, top.map((c) => `${c.id}(${c.score})`).join("  "));
    expect(top[0].repo).toBe("eng");
  });

  it("pickWinner 在真实池上选优且遵守阈值", () => {
    if (!have) return;
    const req = "Godot 2D 角色移动与平台跳跃";
    const scored = pool.map((c) => ({ ...c, score: scoreSkill(req, { name: c.id, title: c.title, description: c.description }) }));
    const winner = pickWinner(scored);
    console.log(`[pickWinner ${req}] => ${winner?.id ?? "无"} (${winner?.score ?? "-"} 分)`);
    expect(winner).not.toBeNull();
    expect(winner?.id).toContain("godot");
  });
});
