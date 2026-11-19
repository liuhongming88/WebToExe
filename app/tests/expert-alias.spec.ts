// 导入专家别名生效契约（V8.5）
// 目标：129 位桌面专家每一位都必须能被 @ 命中——名称能打的直接打，
// 名称带空格 / · / 括号的靠导入时生成的别名；且不能被内置 Agent / 专家抢先命中。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  matchMention,
  mentionCandidates,
  mergeExpertDocs,
  nameAlias,
  resolveMention,
  type EmployeeMeta,
} from "../src/stores/employee";

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), "public", file), "utf8")) as T;
}

const extDoc = readJson<{ experts: Record<string, { id: string; name: string; aliases?: string[] }> }>(
  "experts.ext.json",
);
const builtinDoc = readJson<{ experts: Record<string, unknown> }>("experts.json");
const registry = readJson<{
  agents?: Record<string, { name?: string; aliases?: string[] }>;
}>("agent_registry.json");

const merged = mergeExpertDocs([builtinDoc, extDoc]);
const agents: EmployeeMeta[] = Object.entries(registry.agents ?? {}).map(([id, a]) => ({
  id,
  name: a?.name ?? id,
  kind: "agent",
  layer: "L1",
  aliases: a?.aliases ?? [],
}));
const all = [...agents, ...merged.experts];
const extList = Object.values(extDoc.experts);

/** 团队页会展示的 @ 别名：显式别名优先，否则回落到 nameAlias */
function shownTokens(e: { name: string; aliases?: string[] }): string[] {
  return e.aliases?.length ? e.aliases : [nameAlias(e.name)];
}

/** 该 token 是否能被 @ 解析器完整读出来（不含空格/·/括号等） */
function isMentionable(token: string): boolean {
  return /^[\w\u4e00-\u9fa5-]+$/.test(token);
}

describe("导入专家别名", () => {
  it("每位专家至少有一个可 @ 的展示 token，且全部能解析回自己", () => {
    const failures: string[] = [];
    for (const e of extList) {
      const tokens = shownTokens(e).filter(Boolean);
      const ok = tokens.some((t) => {
        if (!isMentionable(t)) return false;
        const hit = resolveMention(t, all);
        return hit?.id === e.id;
      });
      if (!ok) failures.push(`${e.name} → ${tokens.join(" / ")}`);
    }
    expect(failures, `以下专家 @ 不中：\n${failures.join("\n")}`).toEqual([]);
  });

  it("别名不会被内置 Agent / 内置专家抢先命中", () => {
    const conflicts: string[] = [];
    for (const e of extList) {
      for (const t of shownTokens(e)) {
        if (!isMentionable(t)) continue;
        const hit = resolveMention(t, all);
        if (hit && hit.id !== e.id) {
          conflicts.push(`${e.name} 的 @${t} 被 ${hit.name}（${hit.id}）抢走`);
        }
      }
    }
    expect(conflicts, conflicts.join("\n")).toEqual([]);
  });

  it("@别名 + 任务 能正确切出剩余指令", () => {
    const cases: Array<[string, string]> = [
      ["@阿客实验室市场部 做一期品牌内容", "阿客实验室市场部"],
      ["@项目管理_敏捷教练 规划下个冲刺", "项目管理_敏捷教练"],
      ["@数据洞察报表分析流程规范 出一份周报", "数据洞察报表分析流程规范"],
      ["@编程专家 审查这段 C++", "编程专家"],
      ["@编程 审查这段 C++", "编程"],
    ];
    for (const [text, token] of cases) {
      const m = matchMention(text);
      expect(m.token, text).toBe(token);
      const hit = resolveMention(m.token!, all);
      expect(hit, `@${token} 未命中`).toBeTruthy();
      expect(m.rest.length, text).toBeGreaterThan(0);
    }
  });

  it("@ 候选列表能搜到别名专家", () => {
    for (const e of extList.filter((x) => (x.aliases ?? []).length)) {
      const alias = e.aliases![0];
      const list = mentionCandidates(`@${alias}`, all, 200);
      expect(list.some((x) => x.id === e.id), `${e.name} 的 @${alias} 不在候选里`).toBe(true);
    }
  });
});
