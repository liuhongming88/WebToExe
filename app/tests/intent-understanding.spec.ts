// 副脑从「分类器」升级为「意图理解器」后的回归测试：
// 副脑输出 action（用户要我执行什么动作），前端直采，不再只靠正则猜词。
import { describe, expect, it } from "vitest";
import { classifyIntent } from "../src/utils/intentClassifier";
import { parseIntentAgentReply } from "../src/utils/intentUnderstanding";
import { classifyUserIntent, buildPromptBlock, domainLockBlock, type RequirementSpec } from "../src/stores/requirement";

describe("副脑 action 直采：真正听懂「做什么动作」", () => {
  it("副脑判 analyze 能覆盖正则的 create（分析不被当成写代码）", () => {
    const r = classifyIntent("分析我们平台项目", {
      intent_type: "analyze",
      action: "analyze",
      confidence: 88,
    });
    expect(r.action).toBe("analyze");
    expect(r.confidence).toBeGreaterThanOrEqual(85);
  });

  it("副脑判 delete 映射为 create（删除是执行任务，走工具闭环）", () => {
    const r = classifyIntent("删掉那个临时文件", {
      intent_type: "code",
      action: "delete",
      confidence: 90,
    });
    expect(r.action).toBe("create");
  });

  it("副脑判 move 映射为 create（移动/改名也是执行任务）", () => {
    const r = classifyIntent("把 main.cpp 改名为 app.cpp", {
      intent_type: "code",
      action: "move",
      confidence: 90,
    });
    expect(r.action).toBe("create");
  });

  it("正则硬信号 create(90) 不被副脑误判 chat 覆盖（防弱模型回归）", () => {
    const r = classifyIntent("写个计算器程序", {
      intent_type: "chat",
      action: "chat",
      confidence: 60,
    });
    expect(r.action).toBe("create");
  });

  it("副脑判 chat 且够自信（≥70）能覆盖正则 create(90)，弱模型（<70）不覆盖", () => {
    // 弱模型拿不准（60）→ 正则 create(90) 保留
    expect(
      classifyIntent("写个计算器程序", {
        intent_type: "chat",
        action: "chat",
        confidence: 60,
        source: "brain",
      }).action,
    ).toBe("create");
    // 副脑很有把握这是反问/闲聊（82）→ 覆盖正则 create(90)，不再空转生成
    expect(
      classifyIntent("写个计算器程序", {
        intent_type: "chat",
        action: "chat",
        confidence: 82,
        source: "brain",
      }).action,
    ).toBe("chat");
  });
});

describe("用户真实例子回归", () => {
  it("「写个数据看板」判 CREATE，不判 CHAT", () => {
    const intent = classifyUserIntent("写个数据看板", {
      intent_type: "code",
      action: "create",
      confidence: 90,
    });
    expect(intent).toBe("CREATE");
  });

  it("「分析我们平台项目」+ 副脑 analyze 判 ANALYZE，不判 CREATE", () => {
    const intent = classifyUserIntent("分析我们平台项目", {
      intent_type: "analyze",
      action: "analyze",
      confidence: 88,
    });
    expect(intent).toBe("ANALYZE");
  });

  it("无副脑时「分析我们平台项目」正则兜底也判 ANALYZE", () => {
    const intent = classifyUserIntent("分析我们平台项目", null);
    expect(intent).toBe("ANALYZE");
  });
});

describe("功能域锁定：主脑生成不跑偏（看板不再写成打地鼠）", () => {
  it("domainLockBlock(data) 锁定数据大屏，严禁游戏", () => {
    const b = domainLockBlock("data");
    expect(b).toContain("数据");
    expect(b).toContain("严禁生成游戏");
  });

  it("domainLockBlock(空) 返回空串", () => {
    expect(domainLockBlock("")).toBe("");
  });

  it("buildPromptBlock 把功能域写进主脑 prompt", () => {
    const spec = {
      goal: "写个数据看板",
      language: "html",
      domain: "data",
      deliverable: "web",
      gui: false,
      deps: [],
      checks: [],
      notes: [],
      feasibility: "available",
    } as unknown as RequirementSpec;
    const b = buildPromptBlock(spec);
    expect(b).toContain("功能域");
    expect(b).toContain("data");
  });

  it("buildPromptBlock 把副脑理解的功能点/约束/产物名写进主脑 prompt（语义接住）", () => {
    const spec = {
      goal: "做个3D迷宫游戏",
      language: "html",
      domain: "game",
      deliverable: "web",
      gui: false,
      deps: [],
      checks: [],
      notes: [],
      feasibility: "available",
      features: ["通关动画", "计时"],
      constraints: ["离线", "单文件"],
      target: "3D迷宫",
    } as unknown as RequirementSpec;
    const b = buildPromptBlock(spec);
    expect(b).toContain("功能点");
    expect(b).toContain("通关动画");
    expect(b).toContain("约束");
    expect(b).toContain("离线");
    expect(b).toContain("产物名");
    expect(b).toContain("3D迷宫");
  });
});

describe("追问/确认句与疑问语气：不被动作词误判进开发流水线", () => {
  it("「你是说你不能根据你的代码编译副本进行自我优化？」判 CHAT（含『优化』也不能进 modify）", () => {
    expect(classifyUserIntent("你是说你不能根据你的代码编译副本进行自我优化？")).toBe("CHAT");
  });

  it("「你现在自己能进行L6进化不？」判 CHAT（『能…不？』疑问语气）", () => {
    expect(classifyUserIntent("你现在自己能进行L6进化不？")).toBe("CHAT");
  });

  it("复述确认句不误伤真实修改指令「帮我优化这个项目的代码」", () => {
    expect(classifyUserIntent("帮我优化这个项目的代码")).toBe("MODIFY");
  });

  it("「现在写数据看板还会用错工具不？」判 CHAT（『还会…不？』能力问询，不能因『写看板』判 create）", () => {
    expect(classifyUserIntent("现在写数据看板还会用错工具不？")).toBe("CHAT");
  });

  it("能力问询不误伤真实指令「帮我写个数据看板」", () => {
    expect(classifyUserIntent("帮我写个数据看板")).toBe("CREATE");
  });

  it("并列祈使「帮我写个计算器还会写个闹钟」不带疑问尾音，仍判 CREATE", () => {
    expect(classifyUserIntent("帮我写个计算器还会写个闹钟")).toBe("CREATE");
  });
});

describe("多步骤意图任务草稿", () => {
  it("兼容 depends_on / dependsOn，并保留旧字段归一化", () => {
    const ir = parseIntentAgentReply(JSON.stringify({
      action: "create",
      goal: "先调研再实现",
      language: "html",
      ui_type: "web",
      features: ["计分"],
      tasks: [
        { id: "T1", title: "调研", goal: "给出方案", acceptance: ["有结论"], outputs: ["方案"] },
        { id: "T2", title: "实现", goal: "按方案实现", depends_on: ["T1"], inputs: ["方案"] },
        { id: "T3", title: "验收", goal: "独立验收", dependsOn: ["T2"] },
      ],
    }));
    expect(ir?.language).toBe("html");
    expect(ir?.features).toEqual(["计分"]);
    expect(ir?.tasks).toHaveLength(3);
    expect(ir?.tasks?.[1].dependsOn).toEqual(["T1"]);
    expect(ir?.tasks?.[2].dependsOn).toEqual(["T2"]);
    expect(ir?.tasks?.[0].acceptance).toEqual(["有结论"]);
  });

  it("普通单步任务 tasks 为空，多任务最多保留 8 个", () => {
    const single = parseIntentAgentReply(JSON.stringify({
      tasks: [{ title: "唯一任务", goal: "一次完成" }],
    }));
    expect(single?.tasks).toEqual([]);

    const many = parseIntentAgentReply(JSON.stringify({
      tasks: Array.from({ length: 10 }, (_, index) => ({
        id: `T${index + 1}`,
        title: `任务 ${index + 1}`,
        goal: `独立交付 ${index + 1}`,
      })),
    }));
    expect(many?.tasks).toHaveLength(8);
    expect(many?.tasks?.[7]?.id).toBe("T8");
    expect(parseIntentAgentReply('{"goal":"普通任务"}')?.tasks).toEqual([]);
  });
});
