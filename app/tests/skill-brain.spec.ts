// V9.6 技能大脑：分词 / 打分 / 选优 / 市场关键词 的纯函数。
//
// 背景：agent 大脑在内置路由拿不准时，自动在 3 仓库（内置技能库 / 内置子技能仓库 /
// 社区插件市场）搜用户需求相关技能。打分统一放 TS 侧（Rust 只列目录+解析 frontmatter）。
// 本测试守住：CJK 二元组分词、长需求噪音不稀释分数、阈值选优、市场短关键词推导、来源分类。
import { describe, expect, it } from "vitest";
import {
  BRAIN_THRESHOLD,
  marketKeyword,
  pickWinner,
  scoreSkill,
  toCandidate,
  tokenize,
  type BrainCandidate,
} from "../src/utils/skillBrain";

describe("tokenize：CJK 二元组 + 拉丁词", () => {
  it("中文连续串产出二元组（单字串产出单字）", () => {
    expect(tokenize("控制台程序")).toEqual(["控制", "制台", "台程", "程序"]);
    expect(tokenize("海")).toEqual(["海"]);
  });

  it("英文/数字词按 ≥2 字符切分，跳过单字母", () => {
    expect(tokenize("Godot 2D movement")).toEqual(["godot", "2d", "movement"]);
    expect(tokenize("a b")).toEqual([]);
  });

  it("c++ 归一为 cpp，c# 归一为 csharp", () => {
    expect(tokenize("C++ 控制台")).toContain("cpp");
    expect(tokenize("C# 窗体")).toContain("csharp");
  });

  it("混合中英文各取所长，去重", () => {
    const t = tokenize("用 python 统计文本字数");
    expect(t).toContain("python");
    expect(t).toContain("统计");
    expect(t).toContain("字数");
  });
});

describe("scoreSkill：命中 / 未命中 / 噪音不稀释", () => {
  const cppConsole = { name: "cpp_console", title: "C++ 控制台程序", description: "" };
  const unity = { name: "unity-3d-animation", title: "Unity 3D 动画", description: "" };

  it("命中：短需求「做一个控制台程序」高分", () => {
    expect(scoreSkill("做一个控制台程序", cppConsole)).toBeGreaterThanOrEqual(BRAIN_THRESHOLD);
  });

  it("长需求带噪音不稀释：统计文本字数仍是控制台程序", () => {
    const long = "帮我写一个控制台程序用来统计文本字数";
    expect(scoreSkill(long, cppConsole)).toBeGreaterThanOrEqual(BRAIN_THRESHOLD);
  });

  it("未命中：控制台需求对 Unity 动画接近 0", () => {
    expect(scoreSkill("做一个控制台程序", unity)).toBeLessThan(15);
  });

  it("描述域也参与召回（子技能常用长描述）", () => {
    const sub = { name: "godot-2d-movement", title: "Godot 2D 移动", description: "Godot 角色 2D 移动与物理碰撞处理" };
    expect(scoreSkill("Godot 角色 2D 移动与物理", sub)).toBeGreaterThanOrEqual(BRAIN_THRESHOLD);
  });

  it("空查询返回 0", () => {
    expect(scoreSkill("", cppConsole)).toBe(0);
  });
});

describe("pickWinner：阈值 + 来源优先级", () => {
  const mk = (id: string, score: number, source: BrainCandidate["source"]): BrainCandidate => ({
    id,
    repo: source,
    source,
    title: id,
    description: "",
    score,
  });

  it("低于阈值返回 null（保守：不自动接管）", () => {
    const all = [mk("a", 20, "sub"), mk("b", 10, "market")];
    expect(pickWinner(all, 40)).toBeNull();
  });

  it("达到阈值返回最高分候选", () => {
    const all = [mk("a", 45, "sub"), mk("b", 60, "market")];
    expect(pickWinner(all, 40)?.id).toBe("b");
  });

  it("同分时 builtin > sub > market（知识优先于市场 surface）", () => {
    const all = [mk("m", 50, "market"), mk("b", 50, "builtin"), mk("s", 50, "sub")];
    expect(pickWinner(all, 40)?.id).toBe("b");
    expect(pickWinner(all, 40)?.source).toBe("builtin");
  });

  it("空候选返回 null", () => {
    expect(pickWinner([], 40)).toBeNull();
  });
});

describe("marketKeyword：短关键词推导", () => {
  it("有英文词取最长者", () => {
    expect(marketKeyword("用 python 处理 excel 表格")).toBe("python");
  });

  it("纯中文剥虚词后取最长连续片段", () => {
    expect(marketKeyword("帮我做一份PDF文档提取")).toBe("pdf");
    expect(marketKeyword("我要解析文档提取")).toBe("解析文档提取");
    expect(marketKeyword("请把这份长文档的全部文字提取出来")).toBe("全部文字提取");
  });

  it("空串返回空", () => {
    expect(marketKeyword("")).toBe("");
    expect(marketKeyword("   ")).toBe("");
  });
});

describe("toCandidate：来源分类 + 打分", () => {
  it("builtin / sub / market 各归其位，pluginName 只给市场", () => {
    const b = toCandidate({ id: "cpp_console", repo: "builtin", source: "builtin", title: "控制台程序", description: "" }, "控制台程序");
    expect(b.source).toBe("builtin");
    const m = toCandidate({ id: "pdf-tool", repo: "market", source: "market", title: "PDF 工具", description: "", pluginName: "pdf-tool" }, "pdf 工具");
    expect(m.source).toBe("market");
    expect(m.pluginName).toBe("pdf-tool");
  });
});
