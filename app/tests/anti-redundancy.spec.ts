// ponytail 反冗余门禁：新增文件数 / 单文件行数 / 总新增行数的三档判定
import { describe, expect, it } from "vitest";
import { ANTI_REDUNDANCY_RULES, auditRedundancy, REDUNDANCY_LIMITS } from "../src/utils/antiRedundancy";

describe("auditRedundancy · 三档判定", () => {
  it("小改动判为 ok", () => {
    const v = auditRedundancy({ newFiles: 1, totalNewLines: 60, biggestFileLines: 60 });
    expect(v.level).toBe("ok");
    expect(v.reasons).toHaveLength(0);
  });

  it("新增文件越过建议上限判 warn，不阻断", () => {
    const v = auditRedundancy({ newFiles: REDUNDANCY_LIMITS.maxNewFiles + 1, totalNewLines: 120 });
    expect(v.level).toBe("warn");
    expect(v.reasons.join()).toContain("超过建议上限");
  });

  it("新增文件超上限两倍判 block", () => {
    const v = auditRedundancy({ newFiles: REDUNDANCY_LIMITS.maxNewFiles * 2 + 1, totalNewLines: 100 });
    expect(v.level).toBe("block");
    expect(v.advice).toContain("拦截");
  });

  it("单文件行数超两倍判 block 并指出文件名", () => {
    const v = auditRedundancy({
      newFiles: 1,
      totalNewLines: 900,
      biggestFileName: "huge.ts",
      biggestFileLines: REDUNDANCY_LIMITS.maxFileLines * 2 + 1,
    });
    expect(v.level).toBe("block");
    expect(v.reasons.join()).toContain("huge.ts");
  });

  it("总新增行数超两倍判 block", () => {
    const v = auditRedundancy({ newFiles: 2, totalNewLines: REDUNDANCY_LIMITS.maxTotalNewLines * 2 + 1 });
    expect(v.level).toBe("block");
  });

  it("非法入参按 0 处理，不误报", () => {
    const v = auditRedundancy({ newFiles: Number.NaN, totalNewLines: -10 });
    expect(v.level).toBe("ok");
  });
});

describe("ANTI_REDUNDANCY_RULES", () => {
  it("包含极简实现 / 优先复用 / 不造无用轮子三条硬约束", () => {
    expect(ANTI_REDUNDANCY_RULES).toContain("极简实现");
    expect(ANTI_REDUNDANCY_RULES).toContain("优先复用");
    expect(ANTI_REDUNDANCY_RULES).toContain("不造无用轮子");
  });
});
