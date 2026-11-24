import { describe, expect, it } from "vitest";
import {
  dispatchJobModels,
  strongProviderPool,
  type ProviderHealthLike,
} from "../src/stores/scout";

const modelsByProvider: Record<string, string[]> = {
  "strong-a": ["model-strong-a"],
  "strong-b": ["model-strong-b"],
  mid: ["model-mid"],
  weak: ["model-weak"],
};
const modelsOf = (p: ProviderHealthLike) => modelsByProvider[p.id] ?? [];

function ph(id: string, score: number): ProviderHealthLike {
  return { id, score, success_rate: 0.95, latency_ms: 400, state: "healthy" };
}

describe("L6 强模型强制分派", () => {
  it("强模型池只收健康分头部集群", () => {
    const pool = strongProviderPool([
      ph("strong-a", 9.5),
      ph("strong-b", 9.4),
      ph("mid", 6.0),
      ph("weak", 5.5),
    ]);
    const ids = pool.map((p) => p.id);
    expect(ids).toContain("strong-a");
    expect(ids).not.toContain("weak");
    expect(ids).not.toContain("mid");
  });

  it("Architect/Healer 只在强池内分派，绝不下放给弱渠道", () => {
    const providers = [ph("strong-a", 9.5), ph("strong-b", 9.4), ph("mid", 6.0), ph("weak", 5.5)];
    const out = dispatchJobModels(
      [
        { id: "coder", qualityWeight: 1.6, tier: "strong" },
        { id: "fixer", qualityWeight: 1.4, tier: "strong" },
        { id: "reviewer", qualityWeight: 0.7, tier: "normal" },
        { id: "chat", qualityWeight: 0.15, tier: "economy" },
      ],
      providers,
      modelsOf,
    );
    const strongModels = new Set(["model-strong-a", "model-strong-b"]);
    expect(strongModels.has(out.coder)).toBe(true);
    expect(strongModels.has(out.fixer)).toBe(true);
    // 普通/便宜岗不得占用强池
    expect(strongModels.has(out.chat)).toBe(false);
    expect(strongModels.has(out.reviewer)).toBe(false);
  });

  it("只有一家强渠道时，两个强岗共用它而不是让 Healer 降级", () => {
    const out = dispatchJobModels(
      [
        { id: "coder", qualityWeight: 1.6, tier: "strong" },
        { id: "fixer", qualityWeight: 1.4, tier: "strong" },
        { id: "chat", qualityWeight: 0.15, tier: "economy" },
      ],
      [ph("strong-a", 9.0), ph("weak", 6.0)],
      modelsOf,
    );
    expect(out.coder).toBe("model-strong-a");
    expect(out.fixer).toBe("model-strong-a");
    expect(out.chat).toBe("model-weak");
  });

  it("便宜档从渠道尾部取，简单活不抢好模型", () => {
    const out = dispatchJobModels(
      [{ id: "chat", qualityWeight: 0.15, tier: "economy" }],
      [ph("strong-a", 9.0), ph("mid", 8.0), ph("weak", 5.0)],
      modelsOf,
    );
    expect(out.chat).toBe("model-weak");
  });

  it("未声明档位时保持 V8.6 轮转行为不变", () => {
    const providers = [ph("strong-a", 9.2), ph("strong-b", 9.0), ph("mid", 8.0)];
    const out = dispatchJobModels(
      [
        { id: "coder", qualityWeight: 1 },
        { id: "fixer", qualityWeight: 1 },
        { id: "reviewer", qualityWeight: 1 },
      ],
      providers,
      modelsOf,
    );
    expect(new Set(Object.values(out)).size).toBe(3);
  });
});
