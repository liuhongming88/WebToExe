// @vitest-environment jsdom
// 儿童模式对话分流 + 助手入口 + 调色弹窗层级：四条产品要求的回归契约。
//   ① 闲聊 / 问答 → 免费池直接回话，不建项目、不写盘
//   ② 游戏 / 软件 / 工具等制作意图 → 继续走网页 AI（豆包 / DeepSeek）出码链路
//   ③ 千问（tongyi）站点下线，任何列表都不该再出现
//   ④ 右下角助手卡片删除，语音收进输入框左侧的小 W 头像
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { kidShouldBuild, kidTopicWord, KID_LEARNING_TOPICS, withLearningTopic, kidSelfCheckPrompt, KID_SELF_CHECK_ITEMS, KID_REFLECT_QUESTIONS, trimReflections, appendReflection, readReflections, kidCompoundNotice } from "../src/stores/kidmode";
import { isRetiredSite, RETIRED_SITE_IDS } from "../src/stores/webchat";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const KID = read("../src/components/kid/KidHome.vue");
const tpl = KID.slice(KID.indexOf("<template>"), KID.indexOf("<style scoped>"));

/** 儿童模式的真实分流判据：mode === "chat" 走免费池，其余都算要制作 */
const kidRoute = (text: string) => (kidShouldBuild(text) ? "build" : "chat");

describe("儿童模式 · 闲聊走免费池", () => {
  it("打招呼、情绪、常识提问都判为闲聊", () => {
    for (const t of [
      "你好呀",
      "小 W 你叫什么名字",
      "我今天有点不开心",
      "为什么天是蓝色的？",
      "谢谢你的陪伴",
    ]) {
      expect(kidRoute(t), `应走免费池：${t}`).toBe("chat");
    }
  });

  it("游戏 / 软件 / 工具类需求判为制作，继续走豆包 / DeepSeek", () => {
    for (const t of [
      "做一个打地鼠游戏",
      "帮我做个贪吃蛇小游戏",
      "我想要一个会动的电子宠物",
      "设计一个记账小工具",
      "做一个能算加减法的小程序",
      "给游戏加个计分板",
    ]) {
      expect(kidRoute(t), `应走网页 AI 出码：${t}`).toBe("build");
    }
  });
});

describe("儿童模式 · 分流接线", () => {
  it("dispatch 先判闲聊，命中就不再建项目", () => {
    // 只检查 dispatch 函数体：判据必须在 playMagicSfx() 之后、project.ensureAuto 之前
    const start = KID.indexOf("async function dispatch");
    const body = KID.slice(start, KID.indexOf("async function play("));
    const iChat = body.indexOf("!kidShouldBuild(draft.value.trim())");
    const iProject = body.indexOf("project.ensureAuto(draft.value.trim())");
    expect(iChat).toBeGreaterThan(0);
    expect(iProject).toBeGreaterThan(0);
    expect(iChat).toBeLessThan(iProject);
    expect(body).toContain("kidChat(draft.value.trim())");
  });

  it("闲聊只用免费池通道，不调用出码接口", () => {
    const body = KID.slice(KID.indexOf("async function kidChat"), KID.indexOf("async function dispatch"));
    expect(body).toContain("chatWithTools");
    expect(body).toContain('"chat"'); // role=chat → fast 档
    expect(body).not.toContain("fallbackToApi");
    expect(body).not.toContain("finalFallback");
    expect(body).not.toContain("generateViaApi");
  });
});

describe("儿童模式 · 复合任务闸门（安全边界）", () => {
  it("一句话里多件事 → 告知家长，不执行", () => {
    expect(kidCompoundNotice("做一个打地鼠游戏，再做一个贪吃蛇游戏")).not.toBe("");
  });

  it("dispatch 入口挂了复合任务闸门：先判复合、再建项目", () => {
    const start = KID.indexOf("async function dispatch");
    const body = KID.slice(start, KID.indexOf("async function play("));
    // 只锁调用顺序（行为面）：闸门判定必须早于项目创建
    const iNotice = body.indexOf("kidCompoundNotice(");
    const iEnsure = body.indexOf("project.ensureAuto(");
    expect(iNotice).toBeGreaterThan(-1);
    expect(iEnsure).toBeGreaterThan(-1);
    expect(iNotice).toBeLessThan(iEnsure);
  });

  it("命中复合任务时把告知文案显示给孩子（可见状态条）", () => {
    // 用户可见面：告知文案渲染在 role=status 的提示条里
    expect(tpl).toMatch(/class="kid-notice"[^>]*role="status"/);
    expect(tpl).toContain("{{ noticeText }}");
  });

  it("纯制作小游戏（单目标、无目录）→ 放行，不触发告知", () => {
    // 描述「分析颜色」是游戏内容，不是复合分析任务
    expect(kidCompoundNotice("做一个会分析颜色的小游戏")).toBe("");
  });

  it("纯闲聊 → 放行（不误伤陪伴）", () => {
    expect(kidCompoundNotice("你好呀")).toBe("");
    expect(kidCompoundNotice("为什么天是蓝色的")).toBe("");
  });
});

describe("儿童模式 · 助手入口与浮层层级", () => {
  it("右下角助手卡片已删除，语音收进输入框左侧头像", () => {
    expect(tpl).not.toContain('class="helper"');
    expect(tpl).not.toContain("helper-orbit");
    expect(tpl).toContain('class="w-avatar"');
    expect(tpl).toContain("@click=\"toggleVoice\"");
    expect(tpl).toContain('class="ask-row"');
  });

  it("调色弹窗 Teleport 到 body，跳出父级层叠上下文", () => {
    expect(tpl).toContain('<Teleport to="body">');
    expect(tpl).toContain("palettePos.top");
    expect(tpl).toContain("palettePos.right");
    const style = KID.slice(KID.indexOf("<style scoped>"));
    const panel = style.slice(style.indexOf(".palette-panel {"), style.indexOf(".palette-panel {") + 400);
    expect(panel).toContain("position: fixed");
    expect(panel).toMatch(/z-index:\s*\d{4,}/);
  });
});

describe("网页 AI · 千问下线", () => {
  it("tongyi 被标记为退役站点，任何 id 形式都过滤", () => {
    expect(RETIRED_SITE_IDS).toContain("tongyi");
    expect(isRetiredSite("tongyi")).toBe(true);
    expect(isRetiredSite(" TONGYI ")).toBe(true);
    expect(isRetiredSite("doubao")).toBe(false);
    expect(isRetiredSite("deepseek")).toBe(false);
  });

  it("站点清单加载时按退役 → 隐藏 → 其余 过滤", () => {
    const src = read("../src/stores/webchat.ts");
    expect(src).toContain("!isRetiredSite(s.id) && !hidden.includes(s.id)");
    expect(src).toContain("isRetiredSite(r.defaultSite)");
  });

  it("引导页不再出现千问卡片", () => {
    const onboarding = read("../src/components/common/OnboardingOverlay.vue");
    expect(onboarding).not.toContain('{ id: "tongyi"');
  });
});

describe("儿童模式 · 学什么（知识承载）", () => {
  it("没选学科 → 指令原样返回，不硬塞知识", () => {
    expect(withLearningTopic("做个打地鼠", "随便玩")).toBe("做个打地鼠");
    expect(withLearningTopic("做个打地鼠", "")).toBe("做个打地鼠");
    expect(withLearningTopic("做个打地鼠", "不存在的学科")).toBe("做个打地鼠");
  });

  it("选了学科 → 指令末尾追加知识点位 + 要求写进规则", () => {
    const out = withLearningTopic("做个跳跳乐", "数学");
    expect(out.startsWith("做个跳跳乐")).toBe(true);
    expect(out).toContain("凑十法");
    expect(out).toContain("写进游戏规则");
    expect(out).toContain("结算页");
  });

  it("学科列表只有「随便玩」不承载知识，其余都能取到知识点位", () => {
    const empty = KID_LEARNING_TOPICS.filter((t) => !t.word).map((t) => t.label);
    expect(empty).toEqual(["随便玩"]);
    for (const t of KID_LEARNING_TOPICS) expect(kidTopicWord(t.label)).toBe(t.word);
  });

  it("儿童界面挂了学科选择，并把知识点位拼进派发指令", () => {
    expect(KID).toContain("KID_LEARNING_TOPICS");
    expect(KID).toContain("withLearningTopic(");
    expect(KID).toContain("learningTopic");
    expect(tpl).toContain("想学点什么");
  });
});

describe("儿童模式 · 两分钟自检", () => {
  it("自检提示词带齐清单项，且明确「只修必要的、不重写」", () => {
    const p = kidSelfCheckPrompt("打地鼠游戏");
    expect(p).toContain("打地鼠游戏");
    for (const item of KID_SELF_CHECK_ITEMS) expect(p).toContain(item);
    expect(p).toContain("不要重写整个游戏");
    expect(p).toContain("只改确实有问题的几行");
  });

  it("没记住上次想法时用中性描述，不出现空书名号", () => {
    const p = kidSelfCheckPrompt("");
    expect(p).toContain("刚做好的小游戏");
    expect(p).not.toContain("「」");
  });

  it("儿童界面挂上自检按钮，并把上次的想法传进提示词", () => {
    expect(tpl).toContain("两分钟自检");
    expect(KID).toContain("kidSelfCheckPrompt(");
    expect(KID).toContain("lastIdea");
  });
});

describe("儿童模式 · 玩完反思", () => {
  it("三问覆盖「好玩 / 卡住 / 下次加什么」", () => {
    expect(KID_REFLECT_QUESTIONS).toHaveLength(3);
    expect(KID_REFLECT_QUESTIONS[0]).toContain("好玩");
    expect(KID_REFLECT_QUESTIONS[1]).toContain("卡住");
    expect(KID_REFLECT_QUESTIONS[2]).toContain("加什么");
  });

  it("trimReflections 按时间倒序并截断（坏数据不会无限涨）", () => {
    const list = Array.from({ length: 25 }, (_, i) => ({
      at: i,
      game: `g${i}`,
      answers: ["a"],
    }));
    const out = trimReflections(list, 20);
    expect(out).toHaveLength(20);
    expect(out[0].at).toBe(24);
    expect(out[19].at).toBe(5);
    expect(trimReflections(list, 0)).toHaveLength(0);
  });

  it("appendReflection 落盘后能读回，且只留最近 20 条", () => {
    localStorage.removeItem("webtoexe.kidmode.reflections");
    for (let i = 0; i < 22; i += 1) appendReflection(`游戏${i}`, ["好玩", "", ""]);
    const got = readReflections();
    expect(got).toHaveLength(20);
    expect(got[0].game).toBe("游戏21");
    expect(readReflections()[0].answers[0]).toBe("好玩");
  });

  it("儿童界面在玩过之后展示反思卡片（含保存与跳过）", () => {
    expect(KID).toContain("startReflect(");
    expect(KID).toContain("saveReflection(");
    expect(tpl).toContain("玩完想一想");
    expect(tpl).toContain("记下来");
    expect(tpl).toContain("先不写");
  });
});
