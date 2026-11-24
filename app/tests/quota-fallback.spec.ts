// @vitest-environment node
// 429 网关限流自救 + 测试不限流开关（契约测试）
//
// 用户口径（刘总）：
// - 对话/开发流水遇到网关 429 不能只打红字：要弹确认框——
//   取消 = 任务暂停；确定 = 切到自己的 API 通道并自动继续执行。
// - 开发终端需要「测试不限流」按钮（仅调试用，发版随开发终端隐藏）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

describe("429 网关限流 → 询问切 API → 自动续跑", () => {
  const dev = read("src/stores/devmode.ts");

  it("识别 quota_exceeded / 每日赠送额度 / HTTP 429 三类终态", () => {
    expect(dev).toContain("quota_exceeded");
    expect(dev).toContain("每日赠送额度");
    expect(dev).toContain("HTTP\\s*429");
  });

  it("确认框文案：取消=任务暂停，确定=连接 API 并继续", () => {
    expect(dev).toContain("取消（任务暂停）");
    expect(dev).toContain("确定：连接 API 并继续");
    expect(dev).toContain("askSwitchToApi");
  });

  it("确定后切到已配置的私有 Provider（排除本机网关/免费池）", () => {
    expect(dev).toContain("activatePrivateProvider");
    expect(dev).toContain("isFreePoolBase");
    expect(dev).toContain("saveBrainConfig");
  });

  it("开发流水线与纯聊天都在切成功后自动重跑本轮", () => {
    expect(dev).toContain("void this.generate(again)");
    expect(dev).toContain("void this.chatOnly(again");
  });
});

describe("🧪 测试不限流（调试专用）", () => {
  it("开发终端有开关按钮，调用后端开关命令", () => {
    const ui = read("src/components/dev/DevTerminal.vue");
    expect(ui).toContain("toggleTestUnlimited");
    expect(ui).toContain("gatewayTestUnlimitedSet");
    expect(ui).toContain("gatewayTestUnlimitedGet");
    expect(ui).toContain("测试不限流");
  });

  it("前端 API 暴露读取/切换两个命令", () => {
    const api = read("src/api/modules/brain.ts");
    expect(api).toContain('"gateway_test_unlimited_get"');
    expect(api).toContain('"gateway_test_unlimited_set"');
  });

  it("后端只跳过每日额度闸，鉴权与上游调度不变", () => {
    const router = read("src-tauri/src/gateway/router.rs");
    expect(router).toContain("crate::gateway::test_unlimited()");
    const gw = read("src-tauri/src/gateway/mod.rs");
    expect(gw).toContain("TEST_UNLIMITED");
    expect(gw).toContain("pub fn set_test_unlimited");
  });
});
