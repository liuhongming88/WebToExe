// H2 护栏：MCP 代码图谱意图正则必须「强信号才短路，普通分析不误吞」。
//
// 背景：图谱需求由平台自己装、自己跑（不进写盘编译、不交网页 AI），短路本身是正确设计。
// 但旧正则 `分析这个项目里.*(依赖|箭|关系)` 过宽，会把普通分析需求误吞进 MCP lane，
// 连带跳过 Grill-Me 澄清 + 90s 缓冲期吞掉后续输入。本测试锁死收窄后的边界。
import { describe, expect, it } from "vitest";
import { MCP_INTENT_RE } from "../src/stores/orchestrator";

describe("H2 · MCP 图谱意图：强信号命中", () => {
  const hits = [
    "用 codegraph 分析一下当前项目的代码结构",
    "用 graphify 导出知识图谱",
    "把项目里最核心的依赖关系用图谱找出来",
    "分析这个项目里的调用关系",
    "画出模块间的依赖图",
    "看看这个项目的关系网",
  ];
  for (const t of hits) {
    it(`命中：${t.slice(0, 24)}`, () => {
      expect(MCP_INTENT_RE.test(t)).toBe(true);
    });
  }
});

describe("H2 · MCP 图谱意图：普通分析/生成需求不误命中", () => {
  const misses = [
    "帮我写个贪吃蛇",
    "分析这个项目结构，给我讲讲架构",
    "分析本项目结构",
    "分析这个项目里的依赖关系怎么升级到新版本",
    "这个函数的依赖关系有点乱，帮我理理代码",
    "给我讲讲项目的模块划分和调用流程",
  ];
  for (const t of misses) {
    it(`不命中：${t.slice(0, 24)}`, () => {
      expect(MCP_INTENT_RE.test(t)).toBe(false);
    });
  }
});

describe("H2 · MCP 图谱意图：大小写与幂等", () => {
  it("英文工具名大小写不敏感", () => {
    expect(MCP_INTENT_RE.test("用 CodeGraph 看看依赖")).toBe(true);
    expect(MCP_INTENT_RE.test("GRAPHIFY 导出图谱")).toBe(true);
  });
  it("正则无 g 标志，重复 test 结果稳定（幂等）", () => {
    const t = "分析调用关系";
    expect(MCP_INTENT_RE.test(t)).toBe(true);
    expect(MCP_INTENT_RE.test(t)).toBe(true);
  });
});
