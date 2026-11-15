// 多步状态机隔离（体验黑洞#3）：预览面板在新需求开始时必须整体复位，
// 防止上一轮「分析（长文本）」/旧代码残留进本轮代码流步骤造成串台。
import { describe, expect, it, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { usePreviewStore } from "../src/stores/preview";

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("预览面板 reset（多步状态机隔离）", () => {
  it("复位清空 code / versions / patch / viewing / fileUpdated", () => {
    const p = usePreviewStore();
    // 模拟一轮完整的分析→写码：产生代码、版本、Diff 高亮、文件更新标记
    p.set("int main(){}", "第 1 轮");
    p.setPatched("int main(){return 0;}", "第 2 轮", {
      applied: 1,
      addedLines: ["return 0;"],
    });
    p.markFileUpdated("D:/proj/main.cpp");
    expect(p.code).toContain("main");
    expect(p.versions.length).toBe(2);
    expect(p.patch).not.toBeNull(); // Diff 高亮生效（view() 会清 patch，故先断言再切历史）
    p.view(0);
    expect(p.viewing).toBe(0);

    // 新需求开始：整体复位（否则上一轮代码/版本会串台进本轮代码流）
    p.reset();
    expect(p.code).toBe("");
    expect(p.versions).toEqual([]);
    expect(p.viewing).toBe(-1);
    expect(p.patch).toBeNull();
    expect(p.fileUpdatedAt).toBeNull();
    expect(p.fileUpdatedPath).toBe("");
  });

  it("reset 后可从空开始重新积累版本（新任务从零记录）", () => {
    const p = usePreviewStore();
    p.set("old code", "旧任务");
    p.reset();
    expect(p.versions).toEqual([]);
    // 新任务第一轮代码作为版本 1，不残留旧任务版本
    p.set("new code", "第 1 轮");
    expect(p.versions.length).toBe(1);
    expect(p.versions[0].label).toBe("第 1 轮");
    expect(p.code).toBe("new code");
  });
});
