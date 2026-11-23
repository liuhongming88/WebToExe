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
  const agent = read("src/stores/agent.ts") + read("src/stores/agentPrompts.ts");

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
});
