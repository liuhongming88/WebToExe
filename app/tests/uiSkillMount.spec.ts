// UI 审阅技能包（uizze-ui）：自动挂载判定 / 铁律组装 / 缺包降级
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/api/invoke", () => ({
  api: {
    readSkill: vi.fn(async (id: string) => {
      if (id === "uizze-ui") {
        return '---\nname: uizze-ui\nmetadata:\n  version: "1.0.0"\n---\n# The Uizze UI Pack\n';
      }
      throw new Error("no such skill");
    }),
    readSkillAsset: vi.fn(async (id: string, path: string) => {
      if (id === "uizze-ui" && path === "references/workflow.md") {
        return "# Agent workflow\nImage-first UI/UX for agents.\n";
      }
      throw new Error("no such asset");
    }),
  },
}));

const { shouldMountUiSkill, composeUiMountBlock, loadUiMount } = await import(
  "../src/utils/skillMount"
);

describe("shouldMountUiSkill", () => {
  it("网页语言默认挂载，不用记标签", () => {
    expect(shouldMountUiSkill({ language: "html", requirement: "做个商品列表" })).toBe(true);
  });

  it("桌面 GUI 语言也默认挂载", () => {
    expect(shouldMountUiSkill({ language: "cpp_qt", requirement: "画个设置面板" })).toBe(true);
  });

  it("控制台 C++ 任务不挂载（不浪费 token）", () => {
    expect(shouldMountUiSkill({ language: "cpp", requirement: "写个快速排序" })).toBe(false);
  });

  it("需求里点名大屏/看板时，即使语言没定也挂载", () => {
    expect(shouldMountUiSkill({ requirement: "帮我做个销售数据大屏" })).toBe(true);
    expect(shouldMountUiSkill({ requirement: "做个运营看板" })).toBe(true);
  });

  it("显式 @uizze / @uizze-ui 标签能强制挂载", () => {
    expect(shouldMountUiSkill({ language: "cpp", requirement: "@uizze 优化这块界面" })).toBe(true);
    expect(shouldMountUiSkill({ language: "cpp", requirement: "@uizze-ui 重画首页" })).toBe(true);
  });

  it("算法/后端任务不误挂", () => {
    expect(shouldMountUiSkill({ language: "python", requirement: "写个爬虫抓天气" })).toBe(false);
    expect(shouldMountUiSkill({ language: "cpp", requirement: "实现一个链表" })).toBe(false);
  });
});

describe("composeUiMountBlock", () => {
  const { block, log } = composeUiMountBlock({ skill: "uizze-ui", version: "1.0.0" });

  it("头行带技能名与版本", () => {
    expect(block).toContain("Uizze");
    expect(block).toContain("uizze-ui v1.0.0");
  });

  it("四步顺序写死：先审阅 → 先出图 → 1:1 实现 → 渲染比对", () => {
    expect(block).toContain("先审阅");
    expect(block).toContain("先出图");
    expect(block).toContain("1:1 实现");
    expect(block).toContain("渲染比对");
    expect(block.indexOf("先审阅")).toBeLessThan(block.indexOf("先出图"));
  });

  it("明确禁掉塑料模板与只做成功态", () => {
    expect(block).toContain("禁止「紫蓝渐变 + 圆角卡片 + 发光边框」");
    expect(block).toContain("四态必须真实存在");
  });

  it("预算不足时只砍可选 MCP 提示，核心五步保留", () => {
    const tight = composeUiMountBlock({ skill: "uizze-ui", budget: 600 });
    expect(tight.block).toContain("先审阅");
    expect(tight.block).not.toContain("find_ui_references");
    expect(tight.log.join()).toContain("省略 MCP");
  });

  it("日志说明挂了多大一块，便于归因 token 变多", () => {
    expect(log[0]).toContain("uizze-ui");
    expect(log[0]).toContain("字");
  });
});

describe("loadUiMount", () => {
  it("技能已安装：返回铁律块并带上版本与 workflow 字节数", async () => {
    const r = await loadUiMount("做个数据大屏", { language: "html" });
    expect(r.block).toContain("uizze-ui v1.0.0");
    expect(r.log.join()).toContain("已就位");
    expect(r.log.join()).toContain("workflow");
  });

  it("技能未安装：空块 + 一条日志，绝不阻断任务", async () => {
    const r = await loadUiMount("做个数据大屏", { language: "html" }, {
      readSkill: async () => {
        throw new Error("skill not installed");
      },
      readSkillAsset: async () => {
        throw new Error("skill not installed");
      },
    });
    expect(r.block).toBe("");
    expect(r.log.join()).toContain("未安装");
  });

  it("非 UI 任务不读盘、不注入", async () => {
    const r = await loadUiMount("写个二分查找", { language: "cpp" });
    expect(r.block).toBe("");
    expect(r.log).toEqual([]);
  });
});
