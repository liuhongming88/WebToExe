// V9.0 意图理解验收考卷（离线·确定性）
//
// 对照 docs/code-wiki/12-l6-intent-v9-gap.md §3 的 I-L1 ~ I-L6 标尺：
//   - 普通 it        = V9.0 应达标项（当前必须绿）
//   - it.fails       = 已确认未达标项（预期失败；将来修好后会变红，提示把用例转正）
//
// 只测纯逻辑（零模型调用），可离线/CI 反复跑；真实模型在环的语义准确率见报告“未覆盖”。
import { describe, expect, it } from "vitest";
import {
  decideIntent,
  classifyUserIntent,
  isPureChatTurn,
  shouldClarifyIntent,
  decomposeRequirement,
  type IntentCtx,
} from "../src/stores/requirement";
import { classifyIntent } from "../src/utils/intentClassifier";

const ctx = (over: Partial<IntentCtx> = {}): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  ...over,
});

describe("I-L1 关键词命中：7 类动作可判定", () => {
  it("创建 / 修改 / 构建 / 分析 四类都能命中", () => {
    expect(classifyUserIntent("帮我写一个能计分的打地鼠小游戏")).toBe("CREATE");
    expect(classifyUserIntent("把 D:\\main.cpp 的循环改成 while")).toBe("MODIFY");
    expect(classifyUserIntent("把这个项目编译打包成 exe")).toBe("BUILD");
    expect(classifyUserIntent("分析一下这段代码有什么性能问题")).toBe("ANALYZE");
  });

  it("疑问句式请求仍按执行处理（能不能做个计算器 ≠ 闲聊）", () => {
    expect(classifyUserIntent("能不能做个计算器")).toBe("CREATE");
    expect(isPureChatTurn("能不能做个计算器")).toBe(false);
  });
});

describe("I-L2 结构化决策：语言 / 交付形态 / 功能域可解释", () => {
  it("H5 小游戏：html + web + game，置信度 ≥90", () => {
    const d = decideIntent("帮我写一个能计分的打地鼠小游戏", ctx());
    expect(d.language).toBe("html");
    expect(d.ui_type).toBe("web");
    expect(d.domain).toBe("game");
    expect(d.confidence).toBeGreaterThanOrEqual(90);
    expect(shouldClarifyIntent(d)).toBe(false);
  });

  it("显式点名 C++：cpp + console，高置信不追问", () => {
    const d = decideIntent("用 C++ 写个控制台 Hello World", ctx());
    expect(d.language).toBe("cpp");
    expect(d.ui_type).toBe("console");
    expect(d.confidence).toBeGreaterThanOrEqual(90);
  });

  it("安卓 App：mobile 交付形态可识别", () => {
    const d = decideIntent("做个安卓手机 App 记账", ctx());
    expect(d.ui_type).toBe("mobile");
    expect(d.language).toBe("html");
  });
});

describe("I-L3 风险分流：该拦的拦、该放的放", () => {
  it("寒暄只回话，不进入开发流水线", () => {
    expect(isPureChatTurn("你好")).toBe(true);
    expect(isPureChatTurn("谢谢")).toBe(true);
    expect(classifyUserIntent("谢谢")).toBe("CHAT");
  });

  it("只打名词（贪吃蛇）不能误判为闲聊，必须放行流水线", () => {
    expect(isPureChatTurn("贪吃蛇")).toBe(false);
  });

  it("长段粘贴说明文本（无执行信号）判为对话", () => {
    const doc =
      "这次上线整体比较平稳，监控指标没有明显抖动，灰度期间也没有出现新的告警，" +
      "不过从长期看还需要补充容量评估与回归用例，另外文档里对回滚步骤的描述也需要更新，" +
      "我们会持续观察一段时间再决定是否扩大范围。回顾整个灰度过程，缓存命中率维持在预期区间，" +
      "数据库连接池的等待时间也没有超过阈值，前端首屏时间在低端机上略高，但仍在可接受范围，" +
      "后续可以结合埋点数据再做一次对比分析，把高频路径与低频路径区分开，再讨论优化优先级。" +
      "另外，运维同学反馈日志量比上周略有上升，初步判断与新增的调试输出有关，建议在下一个迭代里" +
      "减少冗余日志，同时保留关键链路的结构化字段，方便后续检索与告警联动，具体方案还需要评审。";
    expect(isPureChatTurn(doc)).toBe(true);
  });
});

describe("I-L4 主动澄清：不确定就问，确定就不问", () => {
  it("「帮我写个代码」缺交付形态 → 触发澄清", () => {
    const d = decideIntent("帮我写个代码", ctx());
    expect(d.confidence).toBeLessThan(70);
    expect(shouldClarifyIntent(d)).toBe(true);
  });

  it("明确点名 Vue + 目标路径 → 不追问", () => {
    const d = decideIntent("用 Vue 写一个网页上传文件到 D 盘", ctx());
    expect(d.language).toBe("html");
    expect(shouldClarifyIntent(d)).toBe(false);
  });

  it("上下文锚定优先：已有 C++ 技能上下文时说「写个控制台」不再追问", () => {
    const d = decideIntent("写个控制台程序", ctx({ contextLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.confidence).toBeGreaterThanOrEqual(70);
  });
});

describe("P0-4 语义信号合并：副脑可补规则盲区", () => {
  it("只打名词 + 副脑 code(88) → 提升为 create", () => {
    const r = classifyIntent("贪吃蛇", {
      intent_type: "code",
      confidence: 88,
      language: "html",
      domain: "game",
      ui_type: "web",
    } as never);
    expect(r.action).toBe("create");
    expect(r.confidence).toBeGreaterThanOrEqual(88);
  });

  it("明确的构建指令不被副脑 chat 覆盖", () => {
    const r = classifyIntent("把这个项目编译打包成 exe", {
      intent_type: "chat",
      confidence: 90,
      language: null,
      domain: "",
      ui_type: "",
    } as never);
    expect(r.action).toBe("build");
  });
});

describe("I-L5 拆解：显式枚举可拆（已达标）", () => {
  it("多行 1./2./3. 枚举 → 3 个可执行子任务", () => {
    const parts = decomposeRequirement("1. 修复编译错误\n2. 界面改深色\n3. 打包 exe");
    expect(parts.length).toBe(3);
  });
});

// ↓↓↓ 原 I-L5/I-L6 缺口用例：规则修复后全部转正为强制达标项 ↓↓↓
describe("I-L5 语义理解（修复后强制达标）", () => {
  it("自然语序复合意图「先…再…最后…」拆成 3 步", () => {
    const parts = decomposeRequirement("先修复编译错误，再把界面改成深色，最后打包成 exe");
    expect(parts.length).toBe(3);
    expect(parts[0]).toContain("修复编译错误");
    expect(parts[2]).toContain("打包");
  });

  it("否定句：不是要网页，我要能双击运行的 exe → cpp/gui", () => {
    const d = decideIntent("不是要网页，我要能双击运行的 exe", ctx());
    expect(d.language).toBe("cpp");
    expect(d.ui_type).toBe("gui");
  });

  it("否定变体：不要 H5，用 C++ 写个窗口程序 → cpp/gui", () => {
    const d = decideIntent("不要 H5，用 C++ 写个窗口程序", ctx());
    expect(d.language).toBe("cpp");
    expect(d.ui_type).toBe("gui");
  });

  it("「做个大屏展示销售数据」→ html/dashboard", () => {
    const d = decideIntent("做个大屏展示销售数据", ctx());
    expect(d.language).toBe("html");
    expect(d.ui_type).toBe("dashboard");
  });

  it("槽位澄清：「做个网页」缺内容 → 触发追问", () => {
    const d = decideIntent("做个网页", ctx());
    expect(shouldClarifyIntent(d)).toBe(true);
  });

  it("分层一致：显式「用 C++ 写个控制台 Hello World」P0 动作 = CREATE", () => {
    expect(classifyUserIntent("用 C++ 写个控制台 Hello World")).toBe("CREATE");
  });
});

describe("防回归：新规则不能误伤正常表达", () => {
  it("不含动作动词的顺序长句不拆（避免把一句话切碎）", () => {
    expect(decomposeRequirement("先看一下整体风格，再决定要不要继续聊这个话题").length).toBe(0);
  });

  it("明确点名 Vue + 目标路径仍然不追问", () => {
    const d = decideIntent("用 Vue 写一个网页上传文件到 D 盘", ctx());
    expect(d.language).toBe("html");
    expect(shouldClarifyIntent(d)).toBe(false);
  });

  it("正常网页需求不受否定剥离影响：做一个网页版贪吃蛇 → html", () => {
    const d = decideIntent("做一个网页版贪吃蛇小游戏", ctx());
    expect(d.language).toBe("html");
    expect(d.domain).toBe("game");
  });
});
