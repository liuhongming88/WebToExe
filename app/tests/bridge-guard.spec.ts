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
  const agent = src("src/stores/agent.ts");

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
    const agent = src("src/stores/agent.ts");
    expect(agent).toContain('p.stage === "engine-limited"');
    expect(agent).toContain("failoverSite");
  });
});
