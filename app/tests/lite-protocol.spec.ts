// 首轮瘦身协议回归（V8.4.7）
//
// 真机 22:15 实测：21 个字的需求被包装成 3000+ 字发出去，走「长文本已转为附件发送」通道，
// 网页 AI 要先下附件读附件才肯动笔；刚发出的那段话还会被渲染成气泡回显，反过来被当成"输出结束"。
// 所以首轮只发「你是谁 + 输出什么格式 + 用户要什么」，平台侧规则一概不发。

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("首轮瘦身协议", () => {
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts") + src("src/utils/agentPromptBuild.ts");

  it("liteProtocol 存在且按语言给不同身份卡", () => {
    expect(agent).toContain("function liteProtocol(");
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).toContain('language === "html"');
    expect(seg).toContain('language === "python"');
    expect(seg).toContain("MinGW-w64");
  });

  it("瘦身协议不再携带平台侧行为规则（工具缺口/插件市场/自动装依赖）", () => {
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).not.toContain("CAPABILITY_GAP_RULE");
    expect(seg).not.toContain("DEMAND_DRIVEN_RULE");
    expect(seg).not.toContain("AUTO_INSTALL_RULE");
    expect(seg).not.toContain("ENV_LOCK");
    expect(seg).not.toContain("memoryBlock");
  });

  it("首轮发送走 lite，纠错轮仍走完整协议", () => {
    // 首轮那处必须带 true
    const firstTurn = agent.slice(
      agent.indexOf("第 1 轮：正在向"),
      agent.indexOf("第 1 轮：正在向") + 900,
    );
    expect(firstTurn).toContain("buildProtocol(text, webchat.currentSite, true)");
    // buildProtocol 默认 lite=false，老调用点行为不变
    expect(agent).toContain("async function buildProtocol(requirement: string, siteId?: string, lite = false)");
  });

  it("瘦身协议仍然保留输出格式与需求本体", () => {
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).toContain("【用户需求】");
    expect(seg).toContain("代码块之外一个字都不要写");
    expect(seg).toContain("严禁截断");
  });

  it("首轮协议超单条预算时回退最小内核", () => {
    // 防止 RAG / 设计增强 / 自举 / 续写锚点把首轮重新撑到 4 段
    expect(agent).toContain("WEB_SINGLE_MSG_BUDGET");
    // 压缩时连技能硬约束一起带回来（14354 → 317 字那次的教训）
    expect(agent).toContain("fitProtocolBudget(core, specBlock, WEB_SINGLE_MSG_BUDGET, hardRules)");
    expect(agent).toContain("extractHardRules(");
    expect(agent).toContain("out.length <= WEB_SINGLE_MSG_BUDGET");
  });
});

// 专业 / 儿童模式（网页直连）产品约定：网页 AI 本身就能理解意图，平台只负责「收码 → 编译 → 报错回传」。
// 需求理解 / 设计规范 / 记忆 / 角色协议只服务开发者模式，绝不发给网页 AI。
describe("专业 / 儿童模式极简协议", () => {
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts") + src("src/utils/agentPromptBuild.ts");

  it("网页直连模式判定：只要没开开发者，就只发需求", () => {
    expect(agent).toContain("function isPlainWebMode()");
    expect(agent).toContain("return !useDevmodeStore().enabled;");
  });

  it("首轮只发「编译约束块」+ 需求，不携带设计基调与平台规则", () => {
    const start = agent.indexOf("function liteProtocol(");
    const seg = agent.slice(start, agent.indexOf("const head =", start));
    // 锁「调用了直连判定 + 走编译约束块」，不锁 if 的具体写法
    expect(seg).toContain("isPlainWebMode()");
    expect(seg).toContain("compileConstraintBlock(language)");
    expect(seg).toContain("【用户需求】");
    expect(seg).not.toContain("designTokens");
    expect(seg).not.toContain("CAPABILITY_GAP_RULE");
    expect(seg).not.toContain("designIntel");
  });

  it("纠错只回编译器原话：直连分支必须在补丁格式/反思模板之前返回", () => {
    const start = agent.indexOf("function failurePrompt(");
    const fn = agent.slice(start, agent.indexOf("let unlisteners", start));
    const proAt = fn.indexOf("if (isPlainWebMode())");
    const legacyAt = fn.indexOf("const lower = detail.toLowerCase()");
    expect(proAt).toBeGreaterThan(-1);
    expect(proAt).toBeLessThan(legacyAt);
    expect(fn).toContain("【编译错误】");
  });

  it("开发者模式纠错要求系统化根因调试（证据→根因→验证→最小修复）", () => {
    const start = agent.indexOf("function failurePrompt(");
    const fn = agent.slice(start, agent.indexOf("let unlisteners", start));
    // 四阶段证据链齐全（借鉴 systematic-debugging：先定位真根因，再打最小补丁）
    expect(fn).toContain("【证据】");
    expect(fn).toContain("【根因】");
    expect(fn).toContain("【验证思路】");
    expect(fn).toContain("【最小修复】");
    // 且只在开发者模式：专业/儿童模式在早返回里已离开，绝不把分析模板带给网页 AI
    const proAt = fn.indexOf("if (isPlainWebMode())");
    const evidenceAt = fn.indexOf("【证据】");
    expect(proAt).toBeGreaterThan(-1);
    expect(evidenceAt).toBeGreaterThan(proAt);
  });

  it("不注入任务规格与「专业设计规范」增强块", () => {
    expect(agent).toContain('if (isPlainWebMode()) specBlock = "";');
    expect(agent).toContain('isPlainWebMode() ? "" : await promptEnhanceBlock(requirement)');
  });

  it("儿童模式内置马卡龙风 + 高对比：首轮与纠错都强制带上", () => {
    expect(agent).toContain("function kidStyleRule(");
    expect(agent).toContain("【儿童模式 · 强制马卡龙风 + 高对比】");
    expect(agent).toContain("严禁浅");
    // 首轮与纠错两条链路都必须调用，不能只加在首轮
    expect(agent).toContain("kidStyleRule(language)");
    expect(agent).toContain("kidStyleRule(lang)");
  });
});

// 边界方案：平台不替网页 AI 拆解需求要素，改为声明平台会按什么标准校验产物。
describe("编译约束注入", () => {
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts") + src("src/utils/agentPromptBuild.ts");
  const requirement = src("src/stores/requirement.ts");

  it("专业 / 儿童首轮注入编译约束块", () => {
    const start = agent.indexOf("function liteProtocol(");
    const seg = agent.slice(start, agent.indexOf("const head =", start));
    expect(seg).toContain("compileConstraintBlock(language)");
    expect(agent).toContain("【编译约束 · 平台会按此校验，请一次写对】");
    expect(agent).toContain("只输出一个 ```cpp 代码块");
  });

  it("意图要素校验只记录，不再改写需求重发", () => {
    expect(agent).not.toContain("buildIntentRepairPrompt");
    expect(agent).toContain("意图要素未覆盖");
    expect(requirement).not.toContain("必须实现的关键要素");
  });
});

// 交付前语义审核：证据先于结论（verification-before-completion）。
// 审查员判定「有严重缺陷」时必须附代码证据，杜绝凭感觉打回、拖慢交付。
describe("交付前语义审核 · 证据纪律", () => {
  const prompts = src("src/stores/agentPrompts.ts");

  it("SEMANTIC_REVIEW_NOTE 要求每条结论附代码证据", () => {
    const start = prompts.indexOf("export const SEMANTIC_REVIEW_NOTE = [");
    const seg = prompts.slice(start, prompts.indexOf("].join(", start));
    expect(seg).toContain("证据先于结论");
    expect(seg).toContain("【代码证据】");
    expect(seg).toContain("无证据的怀疑一律视为通过");
  });

  it("仍然严格非阻断：只有核心缺失/崩溃/算错才算严重缺陷", () => {
    const start = prompts.indexOf("export const SEMANTIC_REVIEW_NOTE = [");
    const seg = prompts.slice(start, prompts.indexOf("].join(", start));
    expect(seg).toContain("只有「核心功能缺失 / 会崩溃 / 明显算错」才算严重缺陷");
    expect(seg).toContain("代码风格、可读性、性能优化、轻微不优雅一律不算问题");
  });
});
