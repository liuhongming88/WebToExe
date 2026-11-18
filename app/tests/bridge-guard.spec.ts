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
