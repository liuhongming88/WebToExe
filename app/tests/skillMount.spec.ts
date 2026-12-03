// 多文件技能包挂载（dev-expert-pro）：角色 / @专题 → 按需资料注入
import { describe, expect, it, vi } from "vitest";
import {
  clipText,
  composeMountBlock,
  extractPrincipleSection,
  loadSkillMount,
  parseLeadingTags,
  planMount,
  ROLE_ASSETS,
  TOPIC_ASSETS,
} from "../src/utils/skillMount";

vi.mock("../src/api/invoke", () => ({
  api: {
    readSkill: vi.fn(async () => "---\nname: dev-expert-pro\n---\n# 编程专家 Pro\n"),
    readSkillAsset: vi.fn(async () => "资料正文"),
  },
}));

const SKILL_MD = [
  "---",
  "name: dev-expert-pro",
  'description: "编程专家 Pro"',
  "---",
  "",
  "# 编程专家 Pro",
  "",
  "## 执行原则与规则优先级",
  "",
  "1. **先理解现场再动手。** 确认项目约定与真实入口。",
  "2. **最小完整实现。** 只改实际接线源码。",
  "",
  "## 路由：一个入口，按任务读取",
  "",
  "| 目标 | 资料 |",
].join("\n");

describe("skillMount · @标签解析", () => {
  it("只认输入开头的连续标签", () => {
    expect(parseLeadingTags("@harmonyos 帮我写个鸿蒙卡片")).toEqual(["harmonyos"]);
    expect(parseLeadingTags("@Architect @Coder 写个贪吃蛇")).toEqual(["Architect", "Coder"]);
    // 句中 @ 不当标签（可能是邮箱 / 提到某人）
    expect(parseLeadingTags("把文件发到 @张三 邮箱")).toEqual([]);
  });

  it("五个圆桌角色与 @标签同口径，旧领域同名项收敛为角色别名", () => {
    expect(planMount("@PM 澄清需求")).toEqual({ role: "pm", topics: [] });
    expect(planMount("@product 澄清需求")).toEqual({ role: "pm", topics: [] });
    expect(planMount("@Architect @harmonyos 设计一个插件系统")).toEqual({
      role: "architect",
      topics: ["harmonyos"],
    });
    expect(planMount("@架构师 出一版分层设计")).toEqual({ role: "architect", topics: [] });
    expect(planMount("@QA 审一下这次改动")).toEqual({ role: "qa", topics: [] });
    expect(planMount("@coder 写个冒泡排序")).toEqual({ role: "coder", topics: [] });
    expect(planMount("@Healer 修复编译错误")).toEqual({ role: "healer", topics: [] });
    expect(planMount("@fixer 修复编译错误")).toEqual({ role: "healer", topics: [] });
  });

  it("未知标签不认（员工命名空间不能被当成专题）", () => {
    expect(planMount("@张三 帮我改个 bug")).toEqual({ role: null, topics: [] });
  });

  it("专题最多取 2 个，避免资料把预算吃光", () => {
    expect(planMount("@harmonyos @miniprogram @java 三合一").topics).toEqual([
      "harmonyos",
      "miniprogram",
    ]);
  });
});

describe("skillMount · 资料裁剪", () => {
  it("clipText 截断后明确标注节选", () => {
    const body = "字".repeat(2000);
    const out = clipText(body, 900);
    expect(out.length).toBeLessThanOrEqual(900 + 12);
    expect(out).toContain("后文已省略");
  });

  it("extractPrincipleSection 只取「原则」小节，不把整篇塞进来", () => {
    const out = extractPrincipleSection(SKILL_MD);
    expect(out).toContain("先理解现场再动手");
    expect(out).toContain("最小完整实现");
    expect(out).not.toContain("路由：一个入口");
  });

  it("没有原则小节时返回空串（不回退整篇）", () => {
    expect(extractPrincipleSection("# 只有标题\n正文")).toBe("");
  });
});

describe("skillMount · 注入块组装", () => {
  it("无角色无专题 → 空块（接入前行为零变化）", () => {
    const r = composeMountBlock({
      role: null,
      topics: [],
      principle: "原则",
      assets: [{ path: "references/x.md", bytes: 10, body: "正文" }],
    });
    expect(r.block).toBe("");
    expect(r.log).toEqual([]);
  });

  it("命中专题 → 带判定、资料正文与使用铁律", () => {
    const r = composeMountBlock({
      role: "coder",
      topics: ["harmonyos"],
      principle: "原则一",
      assets: [{ path: "references/harmonyos.md", bytes: 4026, body: "ArkTS 组件说明" }],
    });
    expect(r.block).toContain("【专业资料挂载 · 编程专家 Pro】");
    expect(r.block).toContain("角色=码农");
    expect(r.block).toContain("专题=harmonyos");
    expect(r.block).toContain("references/harmonyos.md（原文 4026B");
    expect(r.block).toContain("禁止凭记忆编造");
    expect(r.log.join("\n")).toContain("已挂载 references/harmonyos.md");
  });

  it("超预算先砍资料、再砍原则，块长必须守住上限", () => {
    const r = composeMountBlock({
      role: "qa",
      topics: ["review"],
      principle: "原则".repeat(400),
      assets: [
        { path: "a.md", bytes: 10, body: "甲".repeat(900) },
        { path: "b.md", bytes: 10, body: "乙".repeat(900) },
      ],
      budget: 900,
    });
    expect(r.block.length).toBeLessThanOrEqual(900);
    expect(r.block).toContain("【专业资料挂载");
  });

  it("@Architect + @harmonyos 并存：预算不足只砍角色资料，专题资料绝不丢", () => {
    const r = composeMountBlock({
      role: "architect",
      topics: ["harmonyos"],
      principle: "原则".repeat(300),
      assets: [
        { path: "references/karpathy-coding-guidelines.md", bytes: 7609, body: "角".repeat(900), kind: "role" },
        { path: "references/harmonyos.md", bytes: 1972, body: "鸿".repeat(900), kind: "topic" },
      ],
      budget: 1200,
    });
    expect(r.block.length).toBeLessThanOrEqual(1200);
    expect(r.block).toContain("references/harmonyos.md");
    // 角色资料（通用编码规范）可整份牺牲；专题必须留
    expect(r.block).not.toContain("references/karpathy-coding-guidelines.md");
    expect(r.log.join("\n")).toContain("references/harmonyos.md");
  });

  it("专题正文超预算时只缩短、不整份丢弃（专题是事实来源）", () => {
    const r = composeMountBlock({
      role: null,
      topics: ["harmonyos"],
      principle: "",
      assets: [{ path: "references/harmonyos.md", bytes: 1972, body: "鸿".repeat(900), kind: "topic" }],
      budget: 400,
    });
    expect(r.block).toContain("references/harmonyos.md");
    expect(r.block.length).toBeLessThanOrEqual(400);
  });
});

describe("skillMount · 读盘入口", () => {
  it("没有标签时完全不读盘（不发 IPC）", async () => {
    const r = await loadSkillMount("帮我写个 C++ 计算器");
    expect(r).toEqual({ block: "", log: [] });
  });

  it("@专题 命中时按包内路径读资料并组装", async () => {
    const r = await loadSkillMount("@harmonyos 帮我写个带列表的 ArkUI 页面");
    expect(r.block).toContain("references/harmonyos.md");
    expect(r.log.join("\n")).toContain("技能包 dev-expert-pro 已就位");
  });

  it("@Architect + @harmonyos：角色标签不再把专题挤出注入块", async () => {
    const r = await loadSkillMount("@Architect @harmonyos 设计一个鸿蒙插件系统");
    expect(r.block).toContain("references/harmonyos.md");
    expect(r.block).toContain("角色=架构师");
    expect(r.block).toContain("专题=harmonyos");
  });

  it("资料表只登记包里真实存在的路径（防手工写错路径）", () => {
    for (const paths of Object.values(TOPIC_ASSETS)) {
      expect(paths.every((p) => p.startsWith("references/"))).toBe(true);
    }
    for (const paths of Object.values(ROLE_ASSETS)) {
      expect(paths.every((p) => p.startsWith("references/"))).toBe(true);
    }
  });
});
