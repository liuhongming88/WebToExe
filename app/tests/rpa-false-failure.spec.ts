// 网页 RPA「假发送失败」回归（21:38 真机）：
// 千问/豆包发送成功后输入框不一定清空，但回复区已经在出字。
// 旧逻辑把「未清空」当失败 → 真实粘贴重发 → 自愈刷新 → 打断正在生成的回答。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf8");
}

describe("RPA 假失败防线", () => {
  const bridge = read("src-tauri/scripts/web_ai_bridge.js");
  const agent =
    read("src/stores/agent.ts") +
    read("src/stores/agentPrompts.ts") +
    read("src/stores/agent/cooldown.ts");

  it("发送基线固定在本轮 deliver 开始，不随第二次 fill 重置", () => {
    expect(bridge).toContain("const replyBaseline");
    expect(bridge).toContain("const replyGrew = function");
    expect(bridge).toContain("const replyGrewAfterFill = replyGrew");
    // 旧实现依赖每次 fill 后重置的 lastReplyLen，已被替换
    expect(bridge).not.toContain("length > lastReplyLen + 20");
  });

  it("送达后所有并发路径立即停手（幂等 markSent）", () => {
    expect(bridge).toContain("let sendSettled = false");
    expect(bridge).toContain("if (sendSettled) return; // 幂等");
    expect(bridge).toContain("if (sendSettled) return;");
  });

  it("回复增长时抑制 send-failed，不再请求真实粘贴", () => {
    expect(bridge).toContain("send-failed suppressed: reply grew");
    expect(bridge).toContain("real paste skipped: reply already growing");
    expect(bridge).toContain("inject verify skipped: reply already growing");
    expect(bridge).toContain("composer empty after send attempt -> treat as sent");
  });

  it("前端在生成中/刚有新增时忽略 send-failed 并暂缓自愈", () => {
    expect(agent).toContain("忽略发送失败信号");
    expect(agent).toContain("暂缓选择器自愈");
    expect(agent).toContain("this.webGenerating ||");
    expect(agent).toContain("lastTextGrowthAt");
  });

  it("提问后短期待回复不计数空抓：WAIT_REPLY_MS 窗口内只等待、不熔断", () => {
    // 真机 13:37「连续 3 次未能从网页提取到代码（未找到代码块），已中止」：
    // 网页 AI 还没开始回答，桥接就把 3 个静默周期当成 3 次空抓熔断，误杀正常等待。
    expect(bridge).toContain("const WAIT_REPLY_MS");
    expect(bridge).toContain("const MAX_EMPTY_STREAK");
    // 窗口内：报 waiting-reply 并 scheduleRetry，绝不调用 reportEmpty（不累计 emptyStreak）
    expect(bridge).toContain("waiting-reply");
    expect(bridge).toContain("网页尚未产生回复，继续等待（不计数、不熔断）…");
    expect(bridge).toContain("Date.now() - lastPromptAt < WAIT_REPLY_MS");
    // 熔断仍保留在 reportEmpty 出口（窗口外才累计）
    expect(bridge).toContain('" 次未能从网页提取到代码（" + why');
  });
});
