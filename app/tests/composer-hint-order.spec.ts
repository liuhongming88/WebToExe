// 🎛 对话框底栏契约：按钮按使用频率排（线路 > 语音 > 截图，截图贴发送键左侧）
// + 忙碌提示分档（首 token 前「深度思考」、有输出才「极速生成」）+ 等待秒表 / 长等待说明。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DEV_TERM = "../src/components/dev/DevTerminal.vue";
const DEV_STORE = "../src/stores/devMode.ts";

const between = (src: string, a: string, b: string) => {
  const i = src.indexOf(a);
  const j = src.indexOf(b, i + 1);
  return i >= 0 && j > i ? src.slice(i, j) : "";
};

describe("🎛 对话框底栏 · 按钮顺序", () => {
  it("左侧：＋ 添加 / ⋯ 工具与权限；右侧：🧹 清空 → ⚙ 设置 → 🎤 语音 → 发送", () => {
    const src = read(DEV_TERM);
    const left = between(src, '<div class="bar-left">', '<div class="bar-right">');
    const right = between(src, '<div class="bar-right">', 'class="send"');
    expect(left).toContain('class="icon plus"');
    expect(left).toContain('class="icon tools"');
    expect(left).toContain("tools-pop");
    expect(left).toContain("setPermLevel(p.id)");
    expect(left).toContain("toggleRoute");
    expect(left).toContain("agent.toggleDebate()");
    expect(left).toContain("emit('open-hub', 'prompts')");
    // 截图已收进 ⋯ 菜单，不再单独占一颗常驻图标
    expect(left).toContain("📷 截图到输入框");
    expect(left).not.toContain('class="icon mic"');
    // 右侧只保留核心四项：清空 / 设置 / 语音 / 发送
    expect(right).toContain('class="icon clear"');
    expect(right).toContain('class="icon settings"');
    expect(right).toContain('class="icon mic"');
    expect(right).not.toContain('class="icon shot"');
    expect(right).not.toContain("route-chip");
  });
});

describe("🧠 忙碌提示 · 分档与等待时间", () => {
  it("两种文案都在，且由 streamSeenText 切档（不再一律喊极速生成）", () => {
    const src = read(DEV_TERM);
    expect(src).toContain("正在极速生成中");
    expect(src).toContain("WebToExeLhm 正在深度思考，请稍后");
    expect(src).toContain('dev.streamSeenText ? "正在极速生成中"');
  });

  it("等多少秒看得见：秒表 + 超 30 秒补一句工具链还在跑", () => {
    const src = read(DEV_TERM);
    expect(src).toContain('class="elapsed"');
    expect(src).toContain("{{ busySec }}s");
    expect(src).toContain('v-if="busySec >= 30"');
    expect(src).toContain("工具链还在跑，别关窗口");
    // 收工归零 + 卸载清定时器，别让秒表在后台空转
    expect(src).toContain("busySec.value = 0;");
    expect(src).toContain("onUnmounted(stopBusyTicker)");
  });

  it("store 侧有 streamSeenText，并且每次开跑都重置为假（避免上一轮的 true 冒充极速生成）", () => {
    const src = read(DEV_STORE);
    expect(src).toContain("streamSeenText: false,");
    expect(src).toContain("this.streamSeenText = true;");
    // beginStreamTurn + 每个 busy=true 入口都要清零
    const busyTrue = (src.match(/this\.busy = true;/g) || []).length;
    const resets = (src.match(/this\.streamSeenText = false; \/\/ 开跑即/g) || []).length;
    expect(busyTrue).toBeGreaterThanOrEqual(4);
    expect(resets).toBe(busyTrue);
  });
});
