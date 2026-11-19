// P0 意图分类器单测（纯函数，与 classifyUserIntent 组成而不重复）
import { describe, expect, it } from "vitest";
import {
  classifyIntent,
  intentLogLine,
  shouldRunIntentClassifier,
  type IntentClassifyResult,
} from "../src/utils/intentClassifier";
import { classifyUserIntent } from "../src/stores/requirement";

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
