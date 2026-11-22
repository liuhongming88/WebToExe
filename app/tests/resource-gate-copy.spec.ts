// P1-5 契约：并行资源条必须「声明容量 + 代码实况」双口径，不能只报名册设计值。
// 真机反馈的原问题：资源条写「gxx 2」让人以为真能并行 2 单，实际编译是全局串行。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const registryPath = resolve(__dirname, "../public/agent_registry.json");

describe("并行资源条 · 声明与实况对齐（P1-5）", () => {
  const data = JSON.parse(readFileSync(registryPath, "utf8"));
  const resources = data.resources as Record<
    string,
    { capacity: number; note: string; actual?: string }
  >;

  it("每个资源都带 actual 实况字段，且不为空", () => {
    expect(Object.keys(resources).length).toBeGreaterThan(0);
    for (const [id, r] of Object.entries(resources)) {
      expect(r.actual, `${id} 缺 actual 实况口径`).toBeTruthy();
      expect(String(r.actual).startsWith("实况")).toBe(true);
    }
  });

  it("编译槽不再冒充 2 路并行：声明 2 但实况必须写明串行", () => {
    const gxx = resources.gxx;
    expect(gxx.capacity).toBe(2);
    expect(gxx.actual).toContain("串行");
    expect(gxx.note).toContain("串行");
  });

  it("未装闸门的资源必须如实标注「未闸」，不能留白", () => {
    expect(resources.extproc.actual).toContain("未闸");
    expect(resources.extproc.note).toContain("未装闸门");
  });

  it("网页通道与文件锁的实况口径与其实现一致（单通道 / 写独占）", () => {
    expect(resources.webchat.actual).toContain("1");
    expect(resources.fs.actual).toContain("写独占");
  });
});
