// 回归：平台输入框附加的「本次操作目标」区块绝不能被意图分类器当成用户需求。
//
// 真机 2026-11-30「张冠李戴」：用户说「理解这个项目，总结后，生成一个数据大屏看板」，
// DevTerminal 在消息末尾自动追加护栏「（本次请求只针对上述目标；不要改动左侧
// 『新建项目』里的当前构建项目）」。该护栏被 classifyIntent/classifyUserIntent 当成
// 用户原话，`构建项目` 命中 BUILD 动词 → 直接编译了上一轮的旧产物（祝你好运.exe）。
//
// 本文件锁定「剥块后必须判 CREATE，绝不判 BUILD」这一契约。
import { describe, expect, it } from "vitest";
import { classifyIntent, classifyIntentRules, mergeBrainAction } from "../src/utils/intentClassifier";
import { stripTargetBlock, targetBlockOf } from "../src/utils/targetBlock";
import { classifyUserIntent } from "../src/stores/requirement";
import { extractDevAnalysisTarget } from "../src/stores/devmodePure";

// 真机完整文本（用户原话 + DevTerminal 追加的目标区块）
const fullText =
  "理解这个项目，总结后，生成一个数据大屏看板\n\n【本次操作目标】\n- 项目目录: E:\\WebToExe 工业级多智能体工作台\n（本次请求只针对上述目标；不要改动左侧「新建项目」里的当前构建项目）";

const body = "理解这个项目，总结后，生成一个数据大屏看板";
const guardBlock =
  "（本次请求只针对上述目标；不要改动左侧「新建项目」里的当前构建项目）";

describe("目标区块剥除（stripTargetBlock / targetBlockOf）", () => {
  it("剥掉区块后只留用户原话", () => {
    expect(stripTargetBlock(fullText)).toBe(body);
    expect(stripTargetBlock("没有区块的普通需求")).toBe("没有区块的普通需求");
  });

  it("能取出区块原文", () => {
    expect(targetBlockOf(fullText)).toContain("本次操作目标");
    expect(targetBlockOf(fullText)).toContain("不要改动左侧");
    expect(targetBlockOf("普通需求")).toBe("");
  });

  it("目标路径仍可单独解析", () => {
    const target = extractDevAnalysisTarget(fullText);
    expect(target).toEqual({ kind: "dir", path: "E:\\WebToExe 工业级多智能体工作台" });
  });
});

describe("真机张冠李戴回归：带目标区块不得判 BUILD", () => {
  it("classifyIntent(完整文本) = create（不是 build）", () => {
    const r = classifyIntent(fullText);
    expect(r.action).toBe("create");
    expect(r.action).not.toBe("build");
  });

  it("classifyUserIntent(完整文本) = CREATE（不是 BUILD）", () => {
    expect(classifyUserIntent(fullText)).toBe("CREATE");
  });

  it("classifyUserIntent(用户原话) = CREATE", () => {
    expect(classifyUserIntent(body)).toBe("CREATE");
  });

  it("单独护栏文案不能触发 build", () => {
    expect(classifyIntent(guardBlock).action).not.toBe("build");
  });

  it("「不要改动…当前构建项目」即使直喂规则层也不是 build", () => {
    // classifyIntentRules 是规则层最内层，直接喂完整文本也不得命中 BUILD
    const r = classifyIntentRules(fullText);
    expect(r.action).not.toBe("build");
  });

  it("「当前构建项目」名词短语不被当成 BUILD 指令", () => {
    // 名词短语不是祈使句：句中的「构建项目」只是对象指称
    expect(classifyIntent("不要改动左侧「新建项目」里的当前构建项目").action).not.toBe("build");
  });
});

describe("真实构建指令仍正常命中", () => {
  it("祈使句『重新编译一下』= build", () => {
    expect(classifyIntent("帮我重新编译一下当前项目").action).toBe("build");
  });

  it("祈使句『编译这个项目』= build", () => {
    expect(classifyIntent("编译这个项目").action).toBe("build");
  });

  it("『打包发布上线』= build", () => {
    expect(classifyIntent("现在打包发布上线").action).toBe("build");
  });
});

describe("中枢大脑智能化：分析意图与否定/切换消歧", () => {
  it("『理解这个项目』判为 analyze（不再是不认识的分析词）", () => {
    expect(classifyIntent("理解这个项目").action).toBe("analyze");
    expect(classifyUserIntent("理解这个项目")).toBe("ANALYZE");
  });

  it("『总结一下项目结构』判为 analyze", () => {
    expect(classifyIntent("总结一下这个项目的结构").action).toBe("analyze");
  });

  it("『理解+生成大屏』仍是 CREATE（带交付动词绝不降级成纯分析）", () => {
    // 关键：分析意图 + 交付动词并存时，必须进生成链路，不能只留一段分析文字
    expect(classifyUserIntent("理解这个项目，总结后，生成一个数据大屏看板")).toBe("CREATE");
    expect(classifyIntent("理解这个项目，总结后，生成一个数据大屏看板").action).toBe("create");
  });

  it("多种否定的『改』都不会被当成正向切换", () => {
    // 「不要/不需要/不用/无需 + 改」：否定保护必须生效，不得把句尾「构建项目」误判 BUILD
    for (const s of [
      "不要改动左侧「新建项目」里的当前构建项目",
      "不需要改动当前构建项目",
      "不用改动当前构建项目",
      "无需改动当前构建项目",
    ]) {
      expect(classifyIntent(s).action).not.toBe("build");
    }
  });

  it("否定后带正向切换仍按新目标走（不要做A，改成B）", () => {
    // 切换词「改成」命中 → 否定保护不拦截（不被判成纯否定 chat），
    // 且绝不因「计算器」残留被误判成 BUILD（张冠李戴同类事故）。
    const r = classifyIntent("不要做计算器了，改成俄罗斯方块");
    expect(r.action).not.toBe("chat");
    expect(r.action).not.toBe("build");
  });
});

describe("中枢大脑用模型判意图：模型副脑语义压过正则高置信", () => {
  it("真实模型判 analyze → 覆盖正则 create(90)（正则只是猜词，模型才懂）", () => {
    const r = classifyIntent("理解这个项目，总结后，生成一个数据大屏看板", {
      intent_type: "analyze",
      action: "analyze",
      target: "E:\\WebToExe 工业级多智能体工作台",
      confidence: 85,
      source: "brain",
    });
    expect(r.action).toBe("analyze");
  });

  it("真实模型判 chat → 覆盖正则 create(90)（元问题/反问只有模型懂）", () => {
    const r = classifyIntent("写数据看板还会用错工具不？", {
      intent_type: "chat",
      action: "chat",
      confidence: 88,
      source: "brain",
    });
    expect(r.action).toBe("chat");
  });

  it("本地关键词降级（source=local）不压过正则高置信——正则仍是安全网", () => {
    // 断网时 Rust 端退本地关键词：它不是模型，只是另一套猜词，不能压过明确指令。
    // 用「分歧」来测：local 判 modify，正则判 create(90) → 正则必须赢。
    const r = classifyIntent("写个贪吃蛇游戏", {
      intent_type: "code",
      action: "modify",
      confidence: 90,
      source: "local",
    });
    expect(r.action).toBe("create");
  });

  it("弱模型（置信<70）不压过正则高置信——避免弱模型误判破坏明确指令", () => {
    const r = classifyIntent("写个贪吃蛇游戏", {
      intent_type: "code",
      action: "chat",
      confidence: 55,
      source: "brain",
    });
    expect(r.action).toBe("create");
  });

  it("模型与正则一致时正常采用（构建指令）", () => {
    const r = classifyIntent("帮我重新编译一下当前项目", {
      intent_type: "code",
      action: "build",
      confidence: 92,
      source: "brain",
    });
    expect(r.action).toBe("build");
  });
});

describe("主脑 100% 权威 + 语义透传（2026-11-30 意图升级）", () => {
  it("副脑语义（domain/features/constraints/goal/target）透传到分类结果，不只吞 action", () => {
    const r = classifyIntent("做个3D迷宫游戏", {
      intent_type: "code",
      action: "create",
      target: "3D迷宫",
      domain: "game",
      features: ["通关动画", "计时"],
      constraints: ["离线", "单文件"],
      goal: "做一个可通关的 3D 迷宫",
      confidence: 88,
      source: "brain",
    });
    expect(r.action).toBe("create");
    expect(r.domain).toBe("game");
    expect(r.target).toBe("3D迷宫");
    expect(r.features).toEqual(["通关动画", "计时"]);
    expect(r.constraints).toEqual(["离线", "单文件"]);
    expect(r.goal).toBe("做一个可通关的 3D 迷宫");
  });

  it("真实模型 ≥70 压过正则高置信（主脑权威）：正则判错 create，模型判 analyze 且语义在场", () => {
    const r = classifyIntent("理解这个项目，总结后，生成一个数据大屏看板", {
      intent_type: "analyze",
      action: "analyze",
      target: "E:\\WebToExe 工业级多智能体工作台",
      domain: "data",
      confidence: 85,
      source: "brain",
    });
    expect(r.action).toBe("analyze");
    expect(r.domain).toBe("data");
    expect(r.target).toBe("E:\\WebToExe 工业级多智能体工作台");
  });

  it("副脑 target=3D迷宫 透传（产物名听大脑），正则 extractWantedProduct 只认 .exe 提取不到", () => {
    // 用户没打 .exe，正则提取空；副脑 target 必须兜住——这就是 3D 迷宫命名根因的回归锁。
    const r = classifyIntent("做个3D迷宫", {
      intent_type: "code",
      action: "create",
      target: "3D迷宫",
      confidence: 80,
      source: "brain",
    });
    expect(r.action).toBe("create");
    expect(r.target).toBe("3D迷宫");
  });

  it("本地降级（source=local）不透传语义当权威——target 仍透传但动作以正则为准", () => {
    // local 是断网关键词，不是模型：动作不压正则，但 target/domain 语义仍可透传给执行层。
    const base = classifyIntentRules("写个贪吃蛇游戏");
    const r = mergeBrainAction(base, {
      intent_type: "code",
      action: "modify",
      target: "贪吃蛇",
      domain: "game",
      confidence: 90,
      source: "local",
    });
    expect(r.action).toBe("create"); // local 不压正则
    expect(r.target).toBe("贪吃蛇"); // 语义仍透传（无害，执行层可用）
  });
});
