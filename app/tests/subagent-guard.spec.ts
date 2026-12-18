// 子代理资源级权限 + 递归护栏（#7）纯函数单测。
// 覆盖两把尺子：递归深度护栏（fail-closed）+ 并发限流拆分（限流不拒绝）。
import { describe, expect, it } from "vitest";
import {
  enforceDispatchDepth,
  splitParallelBatch,
  MAX_PARALLEL_READONLY,
  MAX_DISPATCH_DEPTH,
} from "../src/utils/subagentGuard";

describe("subagentGuard 递归深度护栏（fail-closed）", () => {
  it("深度未超限 → 放行", () => {
    expect(enforceDispatchDepth(0).ok).toBe(true);
    expect(enforceDispatchDepth(MAX_DISPATCH_DEPTH).ok).toBe(true);
  });

  it("深度超限 → blocked 拒绝（防递归失控）", () => {
    const v = enforceDispatchDepth(MAX_DISPATCH_DEPTH + 1);
    expect(v.ok).toBe(false);
    expect(v.stopReason).toBe("blocked");
    expect(v.reason).toContain("递归");
  });

  it("自定义更紧的深度上限生效", () => {
    expect(enforceDispatchDepth(2, 1).ok).toBe(false);
    expect(enforceDispatchDepth(1, 1).ok).toBe(true);
  });
});

describe("subagentGuard 并发限流拆分（限流不拒绝）", () => {
  it("批未超上限 → 原样单片（不误伤）", () => {
    const chunks = splitParallelBatch([1, 2, 3], MAX_PARALLEL_READONLY);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual([1, 2, 3]);
  });

  it("批超上限 → 拆成 ≤maxParallel 的小片", () => {
    const items = Array.from({ length: 8 }, (_, i) => i);
    const chunks = splitParallelBatch(items, 3);
    expect(chunks.length).toBe(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(3);
    expect(chunks.flat()).toEqual(items);
  });

  it("空批 → 返回一个空片（调用方循环安全）", () => {
    const chunks = splitParallelBatch([], 3);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual([]);
  });

  it("maxParallel 非法（0/负）→ 原样单片（保守不拆，绝不丢数据）", () => {
    expect(splitParallelBatch([1, 2, 3], 0)).toHaveLength(1);
    expect(splitParallelBatch([1, 2, 3], -1)).toHaveLength(1);
  });

  it("默认上限 = MAX_PARALLEL_READONLY", () => {
    const items = Array.from({ length: MAX_PARALLEL_READONLY + 2 }, (_, i) => i);
    const chunks = splitParallelBatch(items);
    expect(chunks.length).toBe(2);
    expect(chunks[0].length).toBe(MAX_PARALLEL_READONLY);
  });
});
