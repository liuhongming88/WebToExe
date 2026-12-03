// 真机端测（2026-11-18 晚）暴露的三条硬伤的回归契约：
//   H1 云盘页把搜索框当 composer → 需求被塞进云盘搜索框，平台还以为发出去了
//   H2 每条纠错指令被切成 7-8 段 → 网页 AI 收到碎片，段与段互相打断
//   H3 某一段发不出去仍继续发后面每一段 → 8 段全失败，失败风暴
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("网页桥接：非聊天页守卫", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("识别豆包云盘页（/drive-iframe/、/drive/）", () => {
    expect(bridge).toContain("function isOffChatPage()");
    expect(bridge).toContain("/drive-iframe/");
  });

  it("findInput 第一件事就是拒绝非聊天页（宁可等，也不塞错框）", () => {
    const head = bridge.slice(bridge.indexOf("function findInput()"));
    const body = head.slice(0, head.indexOf("// 1) 站点配置的选择器"));
    expect(body).toContain("isOffChatPage()");
    expect(body).toContain("return null");
  });

  it("拒绝的同时触发页面回正，不会一直干等", () => {
    const idx = bridge.indexOf("function isOffChatPage()");
    const seg = bridge.slice(idx, idx + 800);
    expect(seg.length).toBeGreaterThan(0);
    const findIdx = bridge.indexOf("function findInput()");
    const findSeg = bridge.slice(findIdx, findIdx + 300);
    expect(findSeg).toContain("maybeReturnToChat");
  });
});

describe("网页桥接：子 frame 守卫（眼睛/手对位）", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("检测到自己在下层 frame 就立刻退出，不在 iframe 里当桥接", () => {
    const head = bridge.slice(0, 2000);
    expect(head).toContain("window.top !== window.self");
    expect(head).toContain("return;");
  });

  it("子 frame 只负责把顶层页面从云盘/文件区拉回聊天页", () => {
    const head = bridge.slice(0, 2000);
    expect(head).toContain("drive-iframe");
    expect(head).toContain("location.replace");
  });
});

// 真机 22:15：豆包刚把"附件包含本轮…"的提问气泡渲染出来（+71 字），桥接就判"输出结束"，
// 提取不到代码后连报 3 次错中止。提问回声不是回答。
// V8.4.7：强制抓取会把站点自己的界面文字整块抓下来（云盘页 1.9 KB「使用云盘/文件/搜索历史」），
// 结构完整、长度不小，却零可执行区块——必须能识别出来，不能拿去编译。
describe("网页桥接：站点界面文字不算产物", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("siteUiNoise 要求零可执行区块 + 命中文档菜单词", () => {
    expect(bridge).toContain("function siteUiNoise(");
    const seg = bridge.slice(bridge.indexOf("function siteUiNoise("), bridge.indexOf("function validateCode("));
    expect(seg).toContain("<script");
    expect(seg).toContain("<button");
    expect(seg).toContain("使用云盘");
  });

  it("HTML 校验链路上拦在落盘之前", () => {
    const seg = bridge.slice(bridge.indexOf("function validateCode("), bridge.indexOf("function validateCode(") + 900);
    expect(seg).toContain("siteUiNoise(code)");
  });
});

// V8.4.7：云盘页回正时，侧栏「对话」入口带图标字符/空白，严格相等匹配会得到 0 个候选，
// 回正就此卡死。放宽到标记/归一化文本，并优先站点自带 chat 标记。
describe("网页桥接：回正入口候选放宽", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("按 data-testid / href 里的 chat 找入口", () => {
    const seg = bridge.slice(bridge.indexOf("const clickChatEntry"), bridge.indexOf("const clickChatEntry") + 2200);
    expect(seg).toContain('data-testid*="chat"');
    expect(seg).toContain('a[href*="/chat"');
  });

  it("文本匹配前做空白/零宽归一化", () => {
    const seg = bridge.slice(bridge.indexOf("const clickChatEntry"), bridge.indexOf("const clickChatEntry") + 2200);
    expect(seg).toContain("u200b");
    expect(seg).toContain("norm(el.textContent)");
  });
});

describe("网页桥接：提问回声不算回答", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("onQuiet 在提取前先排除短且无代码围栏的回声", () => {
    const seg = bridge.slice(bridge.indexOf("function onQuiet()"), bridge.indexOf("function headPreview"));
    expect(seg).toContain("replyNow");
    expect(seg).toMatch(/length < 200/);
    expect(seg).toContain("```");
  });
});

describe("网页桥接：分段发送的止损", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts");

  it("每段最少 1500 字（不再把一条指令切成七八段）", () => {
    expect(bridge).toMatch(/const MIN_PART_CHARS = 1500;/);
  });

  it("某段发送失败 → 就地终止队列，而不是继续发下一段", () => {
    const fail = bridge.slice(bridge.indexOf("const failSend = function ()"), bridge.indexOf("const waitCleared = function"));
    expect(fail).toContain("partsActive = false");
    expect(fail).toContain("parts-aborted");
  });

  it("前端收到 parts-aborted 必须停掉自动循环（否则立刻又触发长纠错）", () => {
    const seg = agent.slice(agent.indexOf('if (p.stage === "parts-aborted")'), agent.indexOf('if (p.stage === "sending-part")'));
    expect(seg).toContain("this.pause()");
    expect(seg).toContain("partTotal = 0");
  });
});

// 真机 21:32：DeepSeek 额度耗尽时输入框照收文字、发送按钮点了没反应，
// 平台白填 4 段全部失败，45 秒后才切站。限流预检必须发生在「第一次填字之前」。
describe("网页桥接：限流预检（先探再填）", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("有独立的限流横幅探测函数", () => {
    expect(bridge).toContain("function siteLimitedReason()");
    expect(bridge).toMatch(/使用额度已达上限/);
  });

  it("sendPrompt 在注入前先预检，命中就一个字都不填", () => {
    const head = bridge.slice(bridge.indexOf("function sendPrompt(text)"));
    const body = head.slice(0, head.indexOf("splitDepth = 0"));
    expect(body).toContain("siteLimitedReason()");
    expect(body).toContain("engine-limited");
    expect(body).not.toContain("deliver(payload)");
  });

  it("附件注入与段间推进也预检（中途被限流立刻停）", () => {
    const withFile = bridge.slice(bridge.indexOf("function sendPromptWithFile("));
    expect(withFile.slice(0, 400)).toContain("siteLimitedReason()");
    const pump = bridge.slice(bridge.indexOf("function pumpNextPart()"));
    expect(pump.slice(0, 600)).toContain("siteLimitedReason()");
  });

  it("限流事件复用 engine-limited，直接接到既有切站链路", () => {
    const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts");
    expect(agent).toContain('p.stage === "engine-limited"');
    expect(agent).toContain("failoverSite");
  });
});

// 真机回归（2026-12-03）：看门狗把 "off" 当真值模式，用户选「不干预」或可读性兜底回退后，
// 仍每 1.5s 重灌 forcedCss → 页面永远白底浅字。必须显式跳过 off 与 _gaveUp。
describe("网页桥接：主题看门狗不得覆盖 off / 已回退", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("新任务首条需求先新建对话，避免上一轮上下文混进本轮（网页 AI 错乱）", () => {
    const rust = src("src-tauri/src/commands/app.rs");
    expect(rust).toContain("__WTE_BRIDGE__.newChat");
    expect(rust).toContain("fresh.unwrap_or(false)");
    const agent = src("src/stores/agent.ts");
    // 首次发送带 fresh=true；修复轮保持同一对话
    expect(agent).toContain("api.sendWebPrompt(protocol, true)");
    const repair = agent.slice(agent.indexOf("async sendRepair("), agent.indexOf("async tryHeal("));
    expect(repair).not.toContain("sendWebPrompt(prompt, true)");
  });

  it("看门狗入口显式拦截 off 与 _gaveUp", () => {
    const wd = bridge.slice(bridge.indexOf("window.__WTE_THEME_WD__ = setInterval"));
    const head = wd.slice(0, wd.indexOf("if (!document.getElementById(\"__wte_theme\"))"));
    expect(head).toContain('m === "off"');
    expect(head).toContain("_gaveUp");
  });

  it("off 分支本身只做拆卸，不再写站点 localStorage", () => {
    const off = bridge.slice(bridge.indexOf('if (mode === "off") {'));
    expect(off.slice(0, 900)).toContain("localStorage.removeItem(THEME_KEY)");
    expect(bridge).not.toContain('localStorage.setItem("theme"');
  });
});
