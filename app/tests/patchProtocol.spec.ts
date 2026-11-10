// P2 局部修改协议单测：解析、唯一锚点、行号漂移、冲突回滚
import { describe, expect, it } from "vitest";
import {
  applyPatchText,
  applySearchReplace,
  hasSearchReplace,
  parseSearchReplace,
} from "../src/stores/patchProtocol";

const CPP = `#include <iostream>

int main() {
    int total = 0;
    std::cout << total << std::endl;
    return 0;
}
`;

const block = (search: string, replace: string) =>
  `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;

describe("parseSearchReplace · 解析", () => {
  it("解析连续多块", () => {
    const text = [block("a", "A"), "noise", block("b", "B")].join("\n");
    const patches = parseSearchReplace(text);
    expect(patches).toHaveLength(2);
    expect(patches.map((p) => p.search)).toEqual(["a", "b"]);
    expect(patches.map((p) => p.index)).toEqual([0, 1]);
  });

  it("CRLF 与空 SEARCH 块", () => {
    const text = block("a", "A").replace(/\n/g, "\r\n");
    expect(parseSearchReplace(text)).toHaveLength(1);
    expect(parseSearchReplace(block("   ", "X"))).toHaveLength(0);
  });

  it("hasSearchReplace 只认补丁块", () => {
    expect(hasSearchReplace(block("a", "A"))).toBe(true);
    expect(hasSearchReplace(CPP)).toBe(false);
  });
});

describe("applySearchReplace · 唯一锚点", () => {
  it("唯一锚点精确命中", () => {
    const r = applyPatchText(CPP, block("int total = 0;", "int total = 1;"));
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(1);
    expect(r.newCode).toContain("int total = 1;");
    expect(r.newCode).toContain('#include <iostream>');
  });

  it("锚点出现多次 → AMBIGUOUS，原文不变", () => {
    const src = "int x = 1;\nint x = 1;\n";
    const r = applyPatchText(src, block("int x = 1;", "int x = 2;"));
    expect(r.ok).toBe(false);
    expect(r.failures[0].code).toBe("AMBIGUOUS");
    expect(r.newCode).toBe(src);
  });

  it("锚点不存在 → NOT_FOUND，原文不变", () => {
    const r = applyPatchText(CPP, block("int missing = 0;", "int missing = 1;"));
    expect(r.ok).toBe(false);
    expect(r.failures[0].code).toBe("NOT_FOUND");
    expect(r.newCode).toBe(CPP);
  });
});

describe("applySearchReplace · 行号漂移容忍", () => {
  it("SEARCH 少缩进也能命中，并按原文缩进回填", () => {
    const r = applyPatchText(CPP, block("int total = 0;", "int total = 42;"));
    expect(r.ok).toBe(true);
    expect(r.newCode).toContain("    int total = 42;");
  });

  it("前面补丁改变行数后，后面的补丁仍能定位", () => {
    const patches = parseSearchReplace(
      [
        block("int total = 0;", "int total = 0;\n    int extra = 5;"),
        block("std::cout << total", "std::cout << total + extra"),
      ].join("\n"),
    );
    const r = applySearchReplace(CPP, patches);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(2);
    expect(r.newCode).toContain("int extra = 5;");
    expect(r.newCode).toContain("total + extra");
  });
});

describe("applySearchReplace · 冲突回滚", () => {
  it("任一块失败 → 整批不落地（全有或全无）", () => {
    const patches = parseSearchReplace(
      [block("int total = 0;", "int total = 1;"), block("不存在的锚点", "X")].join("\n"),
    );
    const r = applySearchReplace(CPP, patches);
    expect(r.ok).toBe(false);
    expect(r.applied).toBe(0);
    expect(r.newCode).toBe(CPP);
  });

  it("两块指向同一区域 → 第二块锚点不唯一，整体回滚", () => {
    const patches = parseSearchReplace(
      [block("int total = 0;", "int total = 1;"), block("int total = 0;", "int total = 2;")].join("\n"),
    );
    const r = applySearchReplace(CPP, patches);
    expect(r.ok).toBe(false);
    expect(r.newCode).toBe(CPP);
  });

  it("空补丁集 → EMPTY_SEARCH", () => {
    const r = applySearchReplace(CPP, []);
    expect(r.ok).toBe(false);
    expect(r.failures[0].code).toBe("EMPTY_SEARCH");
  });
});

describe("applySearchReplace · 批量成功率基线", () => {
  it("20 个合法补丁全部命中（成功率 100%，目标 ≥95%）", () => {
    const src = Array.from({ length: 20 }, (_, i) => `int v${i} = ${i};`).join("\n");
    let ok = 0;
    for (let i = 0; i < 20; i++) {
      const r = applyPatchText(src, block(`int v${i} = ${i};`, `int v${i} = ${i + 100};`));
      if (r.ok) ok++;
    }
    expect(ok / 20).toBeGreaterThanOrEqual(0.95);
    expect(ok).toBe(20);
  });
});
