// 意图路由回归测试（V8.3.1）
//
// 真机上抓到的三个连环 bug，用测试钉死，避免以后再犯：
//   1. 「@Coder 写个 Hello World 编译并运行验证」被判成「装配评估」→ 走研究通道，代码根本不写；
//   2. 同一句在 Rust 侧被判成「闲聊」→ 不写盘不编译；
//   3. @Coder / @QA / @UI 这类西式别名未命中员工 → 回退总控，等于没听懂。
//
// 这三条任意一条复发，用户看到的现象就是「平台嘴上答应、手上不动」。
import { describe, expect, it } from "vitest";
import { isResearchAsk, stripMentions } from "../src/utils/researchGate";
import { resolveMention } from "../src/stores/employee";

const EMPLOYEES = [
  { id: "executor_agent", name: "项目经理", aliases: ["执行", "项目经理", "生产", "干活"], kind: "agent", layer: "L1", dept: "生产" },
  { id: "reviewer_agent", name: "质检部长", aliases: ["质检", "审查"], kind: "agent", layer: "L1", dept: "质检" },
  { id: "skill_agent", name: "技能调度 Agent", aliases: ["技能", "技能调度", "技术栈"], kind: "agent", layer: "L1", dept: "技术" },
  { id: "orchestrator_agent", name: "总控调度 Agent", aliases: ["总控", "主脑", "调度", "CEO"], kind: "agent", layer: "L0", dept: "总控" },
] as never[] as Array<{
  id: string;
  name: string;
  aliases?: string[];
  kind: string;
  layer?: string;
  dept?: string;
}>;

describe("写码需求不许被研究通道吃掉", () => {
  it("带 @员工 + 构建动词 + 验证 → 不是研究", () => {
    const t = "@Coder 写一个 C++ 控制台 Hello World，编译成 exe 并运行一遍验证";
    expect(isResearchAsk(t)).toBe(false);
  });

  it("不带 @ 的同款需求同样不进研究", () => {
    expect(isResearchAsk("写一个 C++ 控制台 Hello World，编译成 exe 并运行验证")).toBe(false);
  });

  it("数据大屏 / 游戏 / PDF 这类要产物的需求都不进研究", () => {
    expect(isResearchAsk("做一个销售数据大屏看板")).toBe(false);
    expect(isResearchAsk("做一个打地鼠小游戏网页版")).toBe(false);
    expect(isResearchAsk("生成一份 PDF 月度报告")).toBe(false);
  });

  it("带 @ 前缀 + 礼貌前缀仍能识别为构建", () => {
    expect(isResearchAsk("@UI 帮我做个看板页面")).toBe(false);
  });
});

describe("真正的装配评估仍然要走研究通道", () => {
  it("用户原话（接入 + 判断词）→ 研究", () => {
    expect(isResearchAsk("oc ferry 这类项目要接入免费模型池，关键只看三点")).toBe(true);
  });

  it("判断 + 外部仓库实体 → 研究", () => {
    expect(isResearchAsk("帮我判断 https://github.com/affaan-m/ECC 能不能接进我们平台")).toBe(true);
  });

  it("判断 + owner/repo → 研究", () => {
    expect(isResearchAsk("评估 affaan-m/ECC 这个仓库值不值得集成")).toBe(true);
  });
});

describe("@ 别名解析不再「未命中」", () => {
  it("@Coder / @Dev / @QA / @UI 都能落到具体岗位", () => {
    expect(resolveMention("Coder", EMPLOYEES)?.id).toBe("executor_agent");
    expect(resolveMention("coder", EMPLOYEES)?.id).toBe("executor_agent");
    expect(resolveMention("Dev", EMPLOYEES)?.id).toBe("executor_agent");
    expect(resolveMention("QA", EMPLOYEES)?.id).toBe("reviewer_agent");
    expect(resolveMention("UI", EMPLOYEES)?.id).toBe("skill_agent");
    expect(resolveMention("plugin", EMPLOYEES)?.id).toBe("skill_agent");
    expect(resolveMention("boss", EMPLOYEES)?.id).toBe("orchestrator_agent");
  });

  it("原有中文别名与包含匹配仍然可用", () => {
    expect(resolveMention("质检", EMPLOYEES)?.id).toBe("reviewer_agent");
    expect(resolveMention("质检部长", EMPLOYEES)?.id).toBe("reviewer_agent");
    expect(resolveMention("技能", EMPLOYEES)?.id).toBe("skill_agent");
  });

  it("无法映射的词仍返回 null（不乱认人）", () => {
    expect(resolveMention("xyzabc", EMPLOYEES)).toBeNull();
    expect(resolveMention("", EMPLOYEES)).toBeNull();
  });
});

describe("stripMentions 只剥开头 @，不动正文", () => {
  it("剥一个或两个前缀", () => {
    expect(stripMentions("@Coder 写个贪吃蛇")).toBe("写个贪吃蛇");
    expect(stripMentions("@技术 @Coder 写个贪吃蛇")).toBe("写个贪吃蛇");
  });
  it("正文里的 @ 保留", () => {
    expect(stripMentions("把文件发到 @张三 邮箱")).toBe("把文件发到 @张三 邮箱");
  });
});
