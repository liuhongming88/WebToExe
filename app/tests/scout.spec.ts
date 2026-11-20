//
// 情境参谋（scout）规则验收：
// 1) 三种模式给主脑的口径必须互不串味（儿童不能跑出控制台，专业不能偷偷走 API）
// 2) 闲聊不能被当成开发需求（否则会建项目、落盘、编译）
// 3) 岗位派活必须用网关实时健康度排序，且把最健康的模型给最吃质量的岗位
import { describe, expect, it } from "vitest";
import {
  scoutBrief,
  scoutBriefFor,
  resolvePlatformMode,
  rankProviders,
  dispatchJobModels,
  jobModelReason,
  askScout,
  type ProviderHealthLike,
} from "../src/stores/scout";

describe("scoutBrief · 模式口径", () => {
  it("儿童模式：无论说什么都按玩处理，且带视觉硬约束", () => {
    const b = scoutBrief({ mode: "child", text: "帮我写个销售管理系统" });
    expect(b.taskClass).toBe("play");
    expect(b.route).toBe("webchat-pipeline");
    expect(b.note).toContain("儿童");
    expect(b.constraints.join("|")).toContain("一票否决");
    // 儿童模式绝不能被复杂需求带偏成正式项目
    expect(b.taskClass).not.toBe("complex");
  });

  it("专业模式：闲聊直接对话，不建项目", () => {
    const b = scoutBrief({ mode: "pro", text: "你好" });
    expect(b.taskClass).toBe("chat");
    expect(b.route).toBe("chat-only");
    expect(b.note).toContain("不建项目");
  });

  it("专业模式：单文件小需求走网页直线", () => {
    const b = scoutBrief({ mode: "pro", text: "用 C++ 写个贪吃蛇" });
    expect(b.taskClass).toBe("simple");
    expect(b.route).toBe("webchat-pipeline");
  });

  it("专业模式：复杂需求先出方案，并给出 dev-team 升级路线", () => {
    const b = scoutBrief({ mode: "pro", text: "做一个销售数据大屏看板系统" });
    expect(b.taskClass).toBe("complex");
    expect(b.mustClarify).toBe(true);
    expect(b.route).toBe("dev-team");
    expect(b.note).toContain("方案");
  });

  it("专业模式：网页不可用时不生成网页路线，直接标 API 通道", () => {
    const b = scoutBrief({ mode: "pro", text: "写个时钟", webHealthy: false });
    expect(b.channel).toBe("gateway-api");
  });

  it("开发者模式：交团队实操，且复杂需求必须先吃透", () => {
    const b = scoutBrief({ mode: "dev", text: "做一个带登录和权限的管理后台" });
    expect(b.route).toBe("dev-team");
    expect(b.channel).toBe("gateway-api");
    expect(b.mustClarify).toBe(true);
    expect(b.constraints.join("|")).toContain("编译必须通过");
  });

  it("开发者模式的闲聊不落项目（否则会白编译一轮）", () => {
    const b = scoutBrief({ mode: "dev", text: "你是谁" });
    expect(b.taskClass).toBe("chat");
    expect(b.route).toBe("chat-only");
  });

  it("心流模式隐藏过程，只留结果", () => {
    const b = scoutBrief({ mode: "flow", text: "写个打地鼠" });
    expect(b.constraints.join("|")).toContain("不展示代码");
  });
});

describe("scoutBriefFor · 主流程与 @情境 共用一套口径（#21）", () => {
  it("模式优先级唯一：开发者 > 儿童 > 专业", () => {
    expect(resolvePlatformMode(true, true)).toBe("dev");
    expect(resolvePlatformMode(false, true)).toBe("child");
    expect(resolvePlatformMode(false, false)).toBe("pro");
  });

  it("同一个输入 → 同一份简报（不会一处默认网页健康、另一处不传）", () => {
    const one = scoutBriefFor({ text: "做个销售数据大屏系统", devEnabled: false, kidEnabled: false });
    const two = scoutBrief({ mode: "pro", text: "做个销售数据大屏系统" });
    expect(one).toEqual(two);
  });

  it("网页不健康时，两个入口都切 API 通道", () => {
    const b = scoutBriefFor({
      text: "写个时钟",
      devEnabled: false,
      kidEnabled: false,
      webHealthy: false,
    });
    expect(b.channel).toBe("gateway-api");
  });
});

describe("askScout · 参谋自己思考（不是查表）", () => {
  const ctx = { mode: "dev" as const, text: "做个带登录和权限的管理后台" };

  it("模型给出合法结论时，按模型自己的判断走", async () => {
    const t = await askScout(ctx, async () =>
      JSON.stringify({
        task_class: "complex",
        route: "dev-team",
        channel: "gateway-api",
        must_clarify: true,
        clarify_question: "登录要支持几种角色？",
        constraints: ["后端接口必须先定", "权限要落到每个接口"],
        reasoning: "带登录与权限属于多模块业务，必须先定角色再动手",
      }),
    );
    expect(t.source).toBe("model");
    expect(t.brief.route).toBe("dev-team");
    expect(t.brief.constraints).toEqual(["后端接口必须先定", "权限要落到每个接口"]);
    expect(t.clarifyQuestion).toContain("角色");
    // 模型可以判断「不需要约束」，此时约束就是空数组，而不是套模板硬塞
  });

  it("模型允许给出空约束（说明这条需求没有硬边界）", async () => {
    const t = await askScout({ mode: "pro", text: "写个时钟" }, async () =>
      JSON.stringify({
        task_class: "simple",
        route: "webchat-pipeline",
        channel: "webchat",
        must_clarify: false,
        constraints: [],
        reasoning: "单文件小工具，没有额外边界",
      }),
    );
    expect(t.source).toBe("model");
    expect(t.brief.constraints).toEqual([]);
  });

  it("模型返回非 JSON：本地规则兜底，绝不抛错", async () => {
    const t = await askScout(ctx, async () => "这个需求挺复杂的，建议先聊清楚再动手");
    expect(t.source).toBe("rule");
    expect(t.brief.route).toBe("dev-team");
  });

  it("模型给非法枚举：退回规则层，不把脏值传下去", async () => {
    const t = await askScout(ctx, async () =>
      JSON.stringify({ task_class: "epic", route: "dev-team", channel: "api" }),
    );
    expect(t.source).toBe("rule");
    expect(t.brief.channel).toBe("gateway-api");
  });

  it("模型调用失败（限流/断网）：兜底并说明原因", async () => {
    const t = await askScout(ctx, async () => {
      throw new Error("429 限流");
    });
    expect(t.source).toBe("rule");
    expect(t.reasoning).toContain("429");
  });

  it("渠道健康度会喂给参谋（它据此判断该走哪条通道）", async () => {
    let seen = "";
    await askScout(
      {
        ...ctx,
        providers: [
          { id: "ds", name: "DeepSeek", score: 9.2, success_rate: 0.95, latency_ms: 400, state: "healthy" },
        ],
      },
      async (messages) => {
        seen = messages[1].content;
        return "{}";
      },
    );
    expect(seen).toContain("网关渠道");
    expect(seen).toContain("DeepSeek");
  });
});

describe("rankProviders", () => {
  const p = (
    id: string,
    score: number | null,
    rate: number,
    latency: number,
    state = "healthy",
    exhausted = false,
  ): ProviderHealthLike => ({
    id,
    score,
    success_rate: rate,
    latency_ms: latency,
    state,
    exhausted,
  });

  it("冷却/打光/无评分的渠道一律排除", () => {
    const ranked = rankProviders([
      p("a", 9, 0.9, 300),
      p("b", 8, 0.8, 200, "degraded"),
      p("c", 7, 0.7, 100, "healthy", true),
      p("d", null, 0.5, 100),
    ]);
    expect(ranked.map((x) => x.id)).toEqual(["a"]);
  });

  it("分数优先，其次是成功率，最后才是延迟", () => {
    const ranked = rankProviders([
      p("slow-strong", 9.5, 0.9, 900),
      p("fast-weak", 8.0, 0.9, 120),
      p("mid", 9.5, 0.95, 400),
    ]);
    expect(ranked[0].id).toBe("mid"); // 同分比成功率
    expect(ranked[1].id).toBe("slow-strong");
    expect(ranked[2].id).toBe("fast-weak");
  });
});

describe("dispatchJobModels", () => {
  const providers: ProviderHealthLike[] = [
    { id: "qwen", score: 8, success_rate: 0.9, latency_ms: 300, state: "healthy" },
    { id: "glm", score: 9, success_rate: 0.92, latency_ms: 500, state: "healthy" },
    { id: "ds", score: 9.2, success_rate: 0.95, latency_ms: 400, state: "healthy" },
  ];
  const models: Record<string, string[]> = {
    qwen: ["qwen-plus"],
    glm: ["glm-4.5-flash"],
    ds: ["deepseek-chat"],
  };
  const modelsOf = (p: ProviderHealthLike) => models[p.id] ?? [];

  it("最吃质量的岗位拿最健康的渠道", () => {
    const out = dispatchJobModels(
      [
        { id: "chat", qualityWeight: 0 },
        { id: "coder", qualityWeight: 1 },
      ],
      providers,
      modelsOf,
    );
    expect(out.coder).toBe("deepseek-chat");
  });

  it("岗位之间轮转分摊，避免全挤一家 provider 的额度", () => {
    const out = dispatchJobModels(
      [
        { id: "coder", qualityWeight: 1 },
        { id: "fixer", qualityWeight: 1 },
        { id: "reviewer", qualityWeight: 1 },
      ],
      providers,
      modelsOf,
    );
    const used = new Set(Object.values(out));
    expect(used.size).toBe(3);
  });

  it("没有可用渠道时返回空对象（调用方沿用网关 auto）", () => {
    const out = dispatchJobModels([{ id: "coder", qualityWeight: 1 }], [], modelsOf);
    expect(out).toEqual({});
  });
});

describe("jobModelReason（分派理由必须可解释）", () => {
  it("输出成功率、延迟与健康分", () => {
    const reason = jobModelReason({
      id: "deepseek-chat",
      name: "DeepSeek V3",
      score: 9.2,
      success_rate: 0.95,
      latency_ms: 420,
      state: "healthy",
    });
    expect(reason).toContain("DeepSeek V3");
    expect(reason).toContain("95%");
    expect(reason).toContain("420ms");
    expect(reason).toContain("9");
  });

  it("秒级延迟用 s 展示，缺失评分为 -", () => {
    const reason = jobModelReason({
      id: "slow",
      score: null,
      success_rate: 1,
      latency_ms: 1500,
      state: "healthy",
    });
    expect(reason).toContain("1.5s");
    expect(reason).toContain("100%");
    expect(reason).toContain("-");
  });
});
