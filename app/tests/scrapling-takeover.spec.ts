// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// jsdom 里没有 Tauri IPC：把事件订阅 mock 成空实现，避免 useAgentStore 实例化失败
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import { useAgentStore } from "../src/stores/agent";

/**
 * Scrapling 外部引擎接管：代码块挑选纯逻辑。
 * 只测 pickBestScraplingBlock（纯函数，无网络/无副作用），避免实例化后触发任何 IPC。
 */
describe("scrapling 接管：代码块挑选", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("优先选择 cpp/c++ 代码块（忽略其他语言）", () => {
    const s = useAgentStore();
    const blocks = [
      { lang: "text", code: "a".repeat(10) },
      { lang: "python", code: "b".repeat(100) },
      { lang: "cpp", code: "c".repeat(20) },
    ];
    const best = s.pickBestScraplingBlock(blocks);
    expect(best?.lang).toBe("cpp");
    expect(best?.code).toBe("c".repeat(20));
  });

  it("c++ 别名同样命中（c\+\+ / C++ 大小写不敏感）", () => {
    const s = useAgentStore();
    const best = s.pickBestScraplingBlock([
      { lang: "text", code: "x" },
      { lang: "C++", code: "int main(){}" },
    ]);
    expect(best?.lang).toBe("C++");
  });

  it("无 cpp 时取最大代码块（按字符数）", () => {
    const s = useAgentStore();
    const blocks = [
      { lang: "python", code: "x".repeat(5) },
      { lang: "text", code: "y".repeat(50) },
    ];
    const best = s.pickBestScraplingBlock(blocks);
    expect(best?.code.length).toBe(50);
    expect(best?.lang).toBe("text");
  });

  it("空块 / 空数组返回 null", () => {
    const s = useAgentStore();
    expect(s.pickBestScraplingBlock([])).toBeNull();
    expect(s.pickBestScraplingBlock(null as never)).toBeNull();
  });

  it("单块直接命中", () => {
    const s = useAgentStore();
    const best = s.pickBestScraplingBlock([{ lang: "cpp", code: "abc" }]);
    expect(best?.code).toBe("abc");
  });
});
