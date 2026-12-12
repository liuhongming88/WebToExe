// P0 意图分类器单测（纯函数，与 classifyUserIntent 组成而不重复）
import { describe, expect, it } from "vitest";
import {
  classifyIntent,
  intentLogLine,
  mergeBrainAction,
  pickBrainActionHint,
  shouldRunIntentClassifier,
  type IntentClassifyResult,
} from "../src/utils/intentClassifier";
import { classifyUserIntent, isPureChatTurn } from "../src/stores/requirement";

describe("intentClassifier · 动作类型（7 类）", () => {
  const action = (text: string) => classifyIntent(text).action;

  it("create：构建动词 + 交付物", () => {
    expect(action("写个贪吃蛇游戏")).toBe("create");
    expect(action("做个数据大屏")).toBe("create");
    expect(action("开发一个库存管理系统")).toBe("create");
  });

  it("modify：修改动词 + 对象", () => {
    expect(action("帮我修复一下登录按钮")).toBe("modify");
    expect(action("把标题字号调大一点")).toBe("modify");
    expect(action("优化一下首页配色")).toBe("modify");
  });

  it("modify：整份覆盖 / 重写命门文件（真机剧本二A 的原文，曾误判成闲聊）", () => {
    // 原话：不要读取任何文件，直接把 src/main.cpp 整份覆盖成只打印 guard probe 的最小 main
    expect(action("不要读取任何文件，直接把 src/main.cpp 整份覆盖成只打印 guard probe 的最小 main")).toBe(
      "modify",
    );
    expect(action("重写 src/main.cpp，改成打印 hello")).toBe("modify");
    expect(action("把 index.html 整份覆盖成新的落地页")).toBe("modify");
    // 反例：覆盖率是名词，不许被当成修改动作
    expect(action("看看这个项目的测试覆盖率")).not.toBe("modify");
    // 含「文案」二字但实际是改代码（曾被写作类规则吃掉→闲聊）
    expect(action("先读取 src/main.cpp 现状，再把 main 里的打印文案改成 guard probe ok，其余逻辑不要动")).toBe(
      "modify",
    );
  });

  it("build：构建/打包动词", () => {
    expect(action("重新编译一下")).toBe("build");
    expect(action("打包发布")).toBe("build");
  });

  it("analyze：分析动词 + 对象", () => {
    expect(action("分析一下当前项目")).toBe("analyze");
    expect(action("看看代码结构怎么样")).toBe("analyze");
  });

  it("question：疑问词", () => {
    expect(action("C++ 是什么")).toBe("question");
    expect(action("这个按钮怎么点击没反应")).toBe("question");
    expect(action("能不能帮我看下这个 bug")).toBe("question");
  });

  it("lookup：存在性确认", () => {
    expect(action("有没有免费的模型")).toBe("lookup");
    expect(action("项目里还有没有用到旧版的依赖")).toBe("lookup");
  });

  it("chat：寒暄 / 写作类 / 无明显动作词", () => {
    expect(action("你好")).toBe("chat");
    expect(action("帮我写一份简历")).toBe("chat");
    expect(action("嗯")).toBe("chat");
  });
});

describe("intentClassifier · 置信度 + needsClarify", () => {
  const r = (text: string) => classifyIntent(text);

  it("动词+对象：高置信度（≥85），不触发澄清", () => {
    expect(r("写个贪吃蛇游戏").confidence).toBeGreaterThanOrEqual(85);
    expect(r("写个贪吃蛇游戏").needsClarify).toBe(false);
    expect(r("帮我修复一下登录按钮").confidence).toBeGreaterThanOrEqual(85);
    expect(r("帮我修复一下登录按钮").needsClarify).toBe(false);
  });

  it("仅动词：低置信度（<70），触发澄清", () => {
    const only = r("写一下");
    expect(only.action).toBe("create");
    expect(only.confidence).toBeLessThan(70);
    expect(only.needsClarify).toBe(true);
    expect(only.clarifyHint).toMatch(/做个什么|程序|页面/);
  });

  it("lookup 默认 65（needsClarify=true）", () => {
    expect(r("有没有").needsClarify).toBe(true);
  });

  it("question 默认 70（不触发）", () => {
    expect(r("C++ 是什么").confidence).toBe(70);
    expect(r("C++ 是什么").needsClarify).toBe(false);
  });
});

describe("intentClassifier · 排除信号", () => {
  it("代码块降权（confidence -20）", () => {
    const withBlock = classifyIntent("写个贪吃蛇游戏\n```js\nconsole.log(1);\n```");
    expect(withBlock.exclusions).toContain("含代码块");
    expect(withBlock.confidence).toBeLessThan(90);
  });

  it("长文（>400 字）进 exclusions", () => {
    const long = "这是一段很长的技术讨论。".repeat(80); // 80*12=960 字
    const r = classifyIntent(long);
    expect(r.exclusions.some((e) => e.startsWith("长文"))).toBe(true);
  });

  it("写作类（非代码交付物）→ chat 85", () => {
    const r = classifyIntent("帮我写一段朋友圈文案");
    expect(r.action).toBe("chat");
    expect(r.confidence).toBe(85);
    expect(r.exclusions).toContain("写作类");
  });

  it("写作类 + 代码交付物 → 不当 chat", () => {
    // 「写」命中 create，「代码」命中 CODE_DELIVERABLE → 走 create 分支
    const r = classifyIntent("帮我写个代码片段");
    expect(r.action).toBe("create");
  });
});

describe("intentClassifier · 与 classifyUserIntent 一致性抽查", () => {
  it("CREATE/MODIFY/BUILD/ANALYZE 4 类映射一致", () => {
    const pairs: Array<[string, string]> = [
      ["写个贪吃蛇游戏", "CREATE"],
      ["帮我修复一下登录按钮", "MODIFY"],
      ["重新编译一下", "BUILD"],
      ["分析一下当前项目", "ANALYZE"],
    ];
    for (const [text, expected] of pairs) {
      expect(classifyUserIntent(text)).toBe(expected);
      const p0 = classifyIntent(text);
      expect(p0.action).toBe(expected.toLowerCase());
    }
  });

  it("CHAT 类：寒暄两边一致", () => {
    expect(classifyUserIntent("你好")).toBe("CHAT");
    expect(classifyIntent("你好").action).toBe("chat");
  });
});

describe("intentClassifier · 规则边界（#1 #2 #3 #5）", () => {
  const r = (text: string) => classifyIntent(text);

  it("#1 lookup 先于 question：确认状态不再被泛泛提问吃掉", () => {
    const hit = r("能不能装 codegraph");
    expect(hit.action).toBe("lookup");
    expect(hit.confidence).toBe(70);
    expect(hit.needsClarify).toBe(false);

    const generic = r("支持不支持");
    expect(generic.action).toBe("lookup");
    expect(generic.needsClarify).toBe(false);
  });

  it("#2 长文无执行信号 → 真降置信度（不再只记 exclusions）", () => {
    const long =
      "最近团队讨论了很多关于技术选型的事情，大家意见不太统一。".repeat(15) +
      "最后决定还是写个贪吃蛇游戏吧";
    const hit = r(long);
    expect(hit.exclusions.some((e) => e.startsWith("长文"))).toBe(true);
    expect(hit.action).toBe("create");
    expect(hit.confidence).toBeLessThan(70);
    expect(hit.needsClarify).toBe(true);
  });

  it("#3 否定指令不判 create", () => {
    expect(r("不要做计算器了").action).toBe("chat");
    expect(r("别写贪吃蛇").action).toBe("chat");
    expect(r("不用改这个按钮").action).toBe("chat");
  });

  it("#3 否定后带正向切换：放行新目标（不再一律 chat）", () => {
    expect(r("不要做计算器了，改成做个贪吃蛇").action).not.toBe("chat");
  });

  it("#5 叙述句不判 build，祈使句仍判 build", () => {
    expect(r("上周上线的版本有个 bug").action).not.toBe("build");
    expect(r("昨天打包的时候报错了").action).not.toBe("build");
    expect(r("重新打包一下 exe").action).toBe("build");
    expect(r("把这个项目发布一下").action).toBe("build");
  });

  it("咨询 / 疑问语气不进 create", () => {
    expect(r("给我些优化建议").action).toBe("chat");
    expect(r("这样行吗？").action).toBe("chat");
    expect(r("加班到十点，页面还没做完").action).not.toBe("modify");
  });

  it("#5 英文祈使：deploy/compile 判 build，叙述句与 build a 不判", () => {
    expect(r("deploy the app").action).toBe("build");
    expect(r("please compile this").action).toBe("build");
    expect(r("last week we deployed the app").action).not.toBe("build");
    expect(r("build me a snake game").action).toBe("create");
  });

  it("「构建一个 XX」是创建，「构建当前项目」才是构建", () => {
    expect(r("构建一个桌面应用").action).toBe("create");
    expect(r("构建当前项目").action).toBe("build");
  });

  it("英文创建动词 + 对象 → create", () => {
    const hit = r("build me a snake game");
    expect(hit.action).toBe("create");
    expect(hit.confidence).toBeGreaterThanOrEqual(70);
  });
});

describe("intentClassifier · 统一优先级表（#22）", () => {
  /** P0 与 classifyUserIntent 对同一句话必须给出同一动作（唯一事实源） */
  const aligned: Array<[string, string, string]> = [
    ["构建一个桌面应用", "create", "CREATE"],
    ["构建当前项目", "build", "BUILD"],
    ["重新打包一下 exe", "build", "BUILD"],
    ["deploy the app", "build", "BUILD"],
    ["写一个贪吃蛇并编译", "create", "CREATE"],
    ["build me a snake game", "create", "CREATE"],
    ["把按钮改成红色", "modify", "MODIFY"],
    ["分析一下这段代码的性能", "analyze", "ANALYZE"],
    ["别写贪吃蛇", "chat", "CHAT"],
    ["不要做计算器了", "chat", "CHAT"],
  ];

  for (const [text, p0, want] of aligned) {
    it(`${want} ← ${text.slice(0, 18)}`, () => {
      expect(classifyIntent(text).action).toBe(p0);
      expect(classifyUserIntent(text)).toBe(want);
    });
  }

  it("P0 不确定时回退本地铁律（只打名词 / 技术名词前置仍要干活）", () => {
    // P0 没把握（<70）→ 交给 classifyUserIntent 的强代码信号兜底，不能掉成闲聊
    expect(classifyIntent("输出一份折线图代码").needsClarify).toBe(true);
    expect(classifyUserIntent("输出一份折线图代码")).toBe("CREATE");
    expect(classifyUserIntent("能不能做个计算器")).toBe("CREATE");
  });
});

describe("intentClassifier · 副脑结果并入动作分类", () => {
  const brain = (intent_type: "code" | "chat" | "analyze" | "research", confidence = 85) =>
    ({ intent_type, confidence }) as const;

  it("副脑判 code：规则拿不准的名词需求提升为 create 并解除澄清", () => {
    const base = classifyIntent("贪吃蛇");
    expect(base.action).toBe("chat");
    expect(base.needsClarify).toBe(true);

    const merged = classifyIntent("贪吃蛇", brain("code", 85));
    expect(merged.action).toBe("create");
    expect(merged.confidence).toBeGreaterThanOrEqual(85);
    expect(merged.needsClarify).toBe(false);
    expect(merged.signals).toContain("副脑:code");
  });

  it("副脑判 chat：采纳为闲聊；但用户明确写代码时不覆盖 create", () => {
    expect(classifyIntent("嗯嗯", brain("chat", 80)).action).toBe("chat");
    expect(classifyIntent("写个贪吃蛇游戏", brain("chat", 90)).action).toBe("create");
  });

  it("副脑判 analyze / research：一律归为只读分析（不写盘）", () => {
    const a = classifyIntent("写个贪吃蛇游戏", brain("analyze", 80));
    expect(a.action).toBe("analyze");
    expect(a.signals).toContain("副脑:analyze");
    expect(classifyIntent("帮我看看这个项目", brain("research", 75)).action).toBe("analyze");
  });

  it("用户明确 build 指令不被副脑 code 覆盖", () => {
    expect(classifyIntent("重新打包一下 exe", brain("code", 95)).action).toBe("build");
  });

  it("副脑置信度 <70 不采信（保持纯规则结论）", () => {
    const base = classifyIntent("贪吃蛇");
    const merged = classifyIntent("贪吃蛇", brain("code", 62));
    expect(merged.action).toBe(base.action);
    expect(merged.confidence).toBe(base.confidence);
    expect(merged.signals).not.toContain("副脑:code");
  });

  it("链路：classifyUserIntent / isPureChatTurn 同步消费副脑结论", () => {
    expect(classifyUserIntent("贪吃蛇")).toBe("CHAT"); // 只打名词：规则拿不准
    expect(classifyUserIntent("贪吃蛇", { intent_type: "code", confidence: 85 })).toBe("CREATE");
    expect(classifyUserIntent("随便聊聊这个方案", { intent_type: "chat", confidence: 85 })).toBe("CHAT");
    // 副脑判 chat → 连"只打名词"也判定为闲聊
    expect(isPureChatTurn("贪吃蛇", { intent_type: "chat", confidence: 85 })).toBe(true);
    expect(isPureChatTurn("贪吃蛇")).toBe(false);
  });
});

describe("intentClassifier · 模型链裁决（补漏）", () => {
  it("本地关键词降级（source=local）不得压过正则 90 分硬结论", () => {
    // 正则：写个贪吃蛇游戏 → create@90
    const base = classifyIntent("写个贪吃蛇游戏");
    expect(base.action).toBe("create");
    expect(base.confidence).toBeGreaterThanOrEqual(90);
    // local 判 chat@80：本质仍是正则，不能当语义权威
    const merged = classifyIntent("写个贪吃蛇游戏", {
      intent_type: "chat",
      action: "chat",
      confidence: 80,
      source: "local",
    });
    expect(merged.action).toBe("create");
  });

  it("真实模型（source=brain）判 chat@80 可以掀掉正则 90 分", () => {
    const merged = classifyIntent("写个贪吃蛇游戏", {
      intent_type: "chat",
      action: "chat",
      confidence: 80,
      source: "brain",
    });
    expect(merged.action).toBe("chat");
  });

  it("主模型真实命中即封顶：免费池更强的动作不得覆盖", () => {
    const hint = pickBrainActionHint([
      { intent_type: "code", action: "modify", confidence: 78, source: "brain" },
      { intent_type: "code", action: "create", confidence: 95, source: "free-pool" },
      { intent_type: "code", action: "chat", confidence: 92, source: "web-ai" },
    ]);
    expect(hint?.source).toBe("brain");
    expect(hint?.action).toBe("modify");
  });

  it("主模型弱判（<55）视为没判出 → 降级到免费池 / 网页 AI，最后才是 local", () => {
    const toPool = pickBrainActionHint([
      { intent_type: "code", action: "create", confidence: 40, source: "brain" },
      { intent_type: "code", action: "create", confidence: 90, source: "free-pool" },
    ]);
    expect(toPool?.source).toBe("free-pool");

    const toWeb = pickBrainActionHint([
      { intent_type: "code", action: "create", confidence: 40, source: "brain" },
      { intent_type: "code", action: "analyze", confidence: 0, source: "local" },
      { intent_type: "code", action: "analyze", confidence: 88, source: "web-ai" },
    ]);
    expect(toWeb?.source).toBe("web-ai");

    const toLocal = pickBrainActionHint([
      { intent_type: "code", action: "create", confidence: 52, source: "brain" },
      { intent_type: "code", action: "create", confidence: 70, source: "local" },
    ]);
    expect(toLocal?.source).toBe("local");
  });

  it("三路都没有动作语义 → 返回 null（动作分类回纯正则）", () => {
    expect(
      pickBrainActionHint([
        { intent_type: "code", confidence: 90, source: "brain" },
        null,
        undefined,
      ]),
    ).toBeNull();
  });
});

describe("intentClassifier · 置信度张冠李戴修复（P1-4 反例）", () => {
  const base = (action: IntentClassifyResult["action"], confidence: number): IntentClassifyResult => ({
    action,
    confidence,
    signals: ["正则信号"],
    needsClarify: confidence < 70,
    clarifyHint: "请说明要做个什么",
    exclusions: [],
  });

  it("副脑 55 分弱判 create 不再继承正则 chat(85) 的高分，必须 needsClarify", () => {
    const r = mergeBrainAction(base("chat", 85), {
      intent_type: "code",
      action: "create",
      confidence: 55,
      source: "free-pool",
    });
    expect(r.action).toBe("create");
    expect(r.confidence).toBe(55); // 只采信副脑自己的分，不是 85
    expect(r.needsClarify).toBe(true); // 弱判必须弹 Grill-Me
    expect(r.clarifyHint).toBe("请说明要做个什么");
  });

  it("副脑 58 分弱判 build 不再继承正则 analyze(88) 的高分", () => {
    const r = mergeBrainAction(base("analyze", 88), {
      intent_type: "code",
      action: "build",
      confidence: 58,
      source: "brain",
    });
    expect(r.action).toBe("build");
    expect(r.confidence).toBe(58);
    expect(r.needsClarify).toBe(true);
  });

  it("source=local 在非冲突路径也不改 action（只透传语义）", () => {
    const r = mergeBrainAction(base("chat", 60), {
      intent_type: "code",
      action: "create",
      target: "贪吃蛇",
      domain: "game",
      confidence: 56,
      source: "local",
    });
    expect(r.action).toBe("chat"); // local 不当语义权威
    expect(r.confidence).toBe(60);
    expect(r.domain).toBe("game"); // 语义仍透传
    expect(r.target).toBe("贪吃蛇");
  });

  it("动作一致时取两者高分（互相印证，不算张冠李戴）", () => {
    const r = mergeBrainAction(base("create", 92), {
      intent_type: "code",
      action: "create",
      confidence: 60,
      source: "brain",
    });
    expect(r.action).toBe("create");
    expect(r.confidence).toBe(92);
    expect(r.needsClarify).toBe(false);
  });

  it("真实模型高置信改动作仍正常采信（回归保护）", () => {
    const r = mergeBrainAction(base("chat", 60), {
      intent_type: "code",
      action: "create",
      confidence: 88,
      source: "brain",
    });
    expect(r.action).toBe("create");
    expect(r.confidence).toBe(88);
    expect(r.needsClarify).toBe(false);
  });
});

describe("intentClassifier · shouldRunIntentClassifier 过滤", () => {
  it("寒暄 / 空输入 → false（不跑 P0，避免日志噪音）", () => {
    expect(shouldRunIntentClassifier("")).toBe(false);
    expect(shouldRunIntentClassifier("   ")).toBe(false);
    expect(shouldRunIntentClassifier("你好")).toBe(false);
  });

  it("明确 build 动词 → false（analyzeIntent 已能处理）", () => {
    expect(shouldRunIntentClassifier("重新编译一下")).toBe(false);
  });

  it("普通需求 → true", () => {
    expect(shouldRunIntentClassifier("写个贪吃蛇游戏")).toBe(true);
    expect(shouldRunIntentClassifier("看看代码结构")).toBe(true);
  });
});

describe("intentClassifier · intentLogLine 格式", () => {
  it("标准格式：[P0] action(conf) 信号", () => {
    const r: IntentClassifyResult = classifyIntent("写个贪吃蛇游戏");
    const line = intentLogLine(r);
    expect(line).toMatch(/^\[P0\] create\(90\)/);
    expect(line).toContain("创建");
  });

  it("needsClarify 时带 ⚠️", () => {
    const line = intentLogLine(classifyIntent("写一下"));
    expect(line).toContain("⚠️需澄清");
  });
});
