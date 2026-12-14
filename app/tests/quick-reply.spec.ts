// L1 调度层 · 秒回/路由拦截 纯函数单测（devmodePure.matchQuickReply）
// 核心：Regex + 关键词槽位，毫秒级，不用大模型识别。
// 优先级：系统控制（停/清空/help）> 任务关键词（透传）> 状态/安抚 >
//         咨询/边界 > 寒暄 > 乱码兜底 > null（交大模型）。
import { describe, expect, it } from "vitest";
import { matchQuickReply, QUICK_HELP_TEXT } from "../src/stores/devmodePure";
import type { QuickReplyAction } from "../src/stores/devmodePure";

describe("秒回层：寒暄（block，不调模型）", () => {
  it("你好 → 拦截回话", () => {
    const r = matchQuickReply("你好");
    expect(r?.action).toBe("block");
    expect(r?.reply).toContain("你好");
  });
  it("在吗 → 拦截", () => {
    expect(matchQuickReply("在吗")?.action).toBe("block");
  });
  it("谢谢 → 拦截", () => {
    const r = matchQuickReply("谢谢");
    expect(r?.action).toBe("block");
    expect(r?.reply).toContain("不客气");
  });
  it("再见 → 拦截", () => {
    expect(matchQuickReply("再见")?.action).toBe("block");
  });
  it("你是谁 → 拦截，不暴露底层模型", () => {
    const r = matchQuickReply("你是谁");
    expect(r?.action).toBe("block");
    expect(r?.reply).toContain("WebToExeLhm");
  });
});

describe("秒回层：任务确认（passthrough，秒回后继续 dispatch）", () => {
  it("生成游戏 → 透传 + 秒回", () => {
    const r = matchQuickReply("生成游戏");
    expect(r?.action).toBe("passthrough");
    expect(r?.reply).toContain("生成游戏");
  });
  it("分析项目 → 透传 + 秒回", () => {
    const r = matchQuickReply("分析项目");
    expect(r?.action).toBe("passthrough");
    expect(r?.reply).toContain("项目分析");
  });
  it("做个贪吃蛇游戏 → 透传", () => {
    expect(matchQuickReply("做个贪吃蛇游戏")?.action).toBe("passthrough");
  });
  it("生成一个类似 bilibili 的网页 → 透传", () => {
    expect(matchQuickReply("生成一个类似 bilibili 的网页")?.action).toBe("passthrough");
  });
});

describe("秒回层：优先级（任务 > 寒暄/安抚，绝不先拦）", () => {
  it("『你好，帮我生成个游戏，太慢了』→ 优先生成游戏（透传），不拦寒暄/安抚", () => {
    const r = matchQuickReply("你好，帮我生成个游戏，太慢了");
    expect(r?.action).toBe("passthrough");
    expect(r?.reply).toContain("生成游戏");
  });
  it("『在吗，分析一下这个项目』→ 优先项目分析（透传）", () => {
    expect(matchQuickReply("在吗，分析一下这个项目")?.action).toBe("passthrough");
  });
});

describe("秒回层：系统控制（绝对拦截，防队列混乱）", () => {
  it("停 → abort（中断信号）", () => {
    expect(matchQuickReply("停")?.action).toBe("abort");
  });
  it("别写了 → abort", () => {
    expect(matchQuickReply("别写了")?.action).toBe("abort");
  });
  it("清空 → reset（清理上下文）", () => {
    expect(matchQuickReply("清空")?.action).toBe("reset");
  });
  it("/help → 功能菜单", () => {
    const r = matchQuickReply("/help");
    expect(r?.action).toBe("help");
    expect(r?.reply).toBe(QUICK_HELP_TEXT);
  });
  it("系统指令优先于任务关键词（『停，别生成游戏了』→ abort）", () => {
    expect(matchQuickReply("停，别生成游戏了")?.action).toBe("abort");
  });
});

describe("秒回层：状态/安抚（status，回进度不调模型）", () => {
  it("好了吗 → status", () => {
    expect(matchQuickReply("好了吗")?.action).toBe("status");
  });
  it("太慢了 → status", () => {
    expect(matchQuickReply("太慢了")?.action).toBe("status");
  });
  it("进度 → status", () => {
    expect(matchQuickReply("进度")?.action).toBe("status");
  });
});

describe("秒回层：咨询/能力边界（block，防模型幻觉）", () => {
  it("你能做什么 → 拦截固定介绍", () => {
    const r = matchQuickReply("你能做什么");
    expect(r?.action).toBe("block");
    expect(r?.reply).toContain("网页");
  });
  it("要钱吗 → 拦截（运营文案）", () => {
    expect(matchQuickReply("要钱吗")?.action).toBe("block");
  });
  it("你是gpt吗 → 拦截（防底层模型信息泄露）", () => {
    expect(matchQuickReply("你是gpt吗")?.action).toBe("block");
  });
});

describe("秒回层：乱码兜底（block，引导用户）", () => {
  it("asdfgh → 拦截兜底", () => {
    const r = matchQuickReply("asdfgh");
    expect(r?.action).toBe("block");
    expect(r?.reply).toContain("贪吃蛇");
  });
  it("？？？ → 拦截兜底", () => {
    expect(matchQuickReply("？？？")?.action).toBe("block");
  });
});

describe("秒回层：未命中 → null（交大模型）", () => {
  it("非秒回类需求不拦截", () => {
    expect(matchQuickReply("把按钮改成圆角")).toBeNull();
    expect(matchQuickReply("修复登录页白屏问题")).toBeNull();
  });
  it("复合动词不误伤非生成类需求（防过匹配）", () => {
    expect(matchQuickReply("整理一下游戏列表")).toBeNull();
    expect(matchQuickReply("弄明白这个项目再说")).toBeNull();
    expect(matchQuickReply("造个假项目报告")).toBeNull();
  });
  it("空输入 → null", () => {
    expect(matchQuickReply("")).toBeNull();
    expect(matchQuickReply("   ")).toBeNull();
  });
});

describe("秒回层：同类型语句/短语变体都能触发（实测优化）", () => {
  const cases: Array<[string, QuickReplyAction]> = [
    // 寒暄变体（语气词/口语）
    ["您好呀", "block"],
    ["你好啊", "block"],
    ["嗨喽", "block"],
    ["哈喽呀", "block"],
    ["在不在", "block"],
    ["还在吗", "block"],
    ["谢谢您", "block"],
    ["多谢啦", "block"],
    ["再见啦", "block"],
    ["拜拜喽", "block"],
    ["你是谁呀", "block"],
    ["在吗？", "block"],
    ["你好，", "block"],
    // 任务动词变体（整/弄/来/造 + 量词）
    ["帮我做个游戏", "passthrough"],
    ["搞个贪吃蛇", "passthrough"],
    ["来一个俄罗斯方块", "passthrough"],
    ["整一个网页", "passthrough"],
    ["弄个官网", "passthrough"],
    ["给我做个软件", "passthrough"],
    ["帮我分析一下代码", "passthrough"],
    ["看看这个项目", "passthrough"],
    ["写一个数据大屏", "passthrough"],
    // 系统控制口语变体
    ["停一下", "abort"],
    ["先停", "abort"],
    ["暂停一下", "abort"],
    ["取消掉", "abort"],
    ["算了算了", "abort"],
    ["清空一下", "reset"],
    ["重新来", "reset"],
    ["从头开始", "reset"],
    // 状态变体
    ["好了没有", "status"],
    ["进度怎么样", "status"],
    ["现在到哪了", "status"],
    ["太慢了呀", "status"],
    // 咨询变体
    ["你都会啥", "block"],
    ["收费不", "block"],
    ["要不要钱", "block"],
    ["你用的啥模型", "block"],
    // 乱码变体
    ["qwerty", "block"],
    ["###", "block"],
    ["！！！", "block"],
  ];
  it.each(cases)("「%s」→ %s", (input, action) => {
    expect(matchQuickReply(input)?.action).toBe(action);
  });
});
