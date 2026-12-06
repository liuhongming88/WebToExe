// 🎛 对话框底栏契约：低频操作收进盾牌，右侧保留截图 / 语音（截图贴发送键左侧；全局设置只在左下角导航）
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
  it("左侧：＋ 添加 / 🛡 权限与工具；右侧：📷 截图 → 🎤 语音 → 发送（低频操作收进盾牌）", () => {
    const src = read(DEV_TERM);
    const left = between(src, '<div class="bar-left">', '<div class="bar-right">');
    const right = between(src, '<div class="bar-right">', 'class="send"');
    expect(left).toContain('class="icon plus"');
    expect(left).toContain('class="icon tools"');
    expect(left).toContain("tools-pop");
    expect(left).toContain("setPermLevel(p.id)");
    expect(left).toContain("toggleTestUnlimited");
    expect(left).toContain("clearTerminal()");
    expect(left).toContain("layout.requestOpenHubTab('multiend')");
    expect(left).toContain("runScrapling");
    expect(left).not.toContain("toggleRoute");
    expect(left).not.toContain("agent.toggleDebate()");
    expect(left).not.toContain("open-hub");
    // 截图为右侧常驻相机按钮（一点即拍），🛡 菜单里不再重复一份
    expect(left).not.toContain("截图到输入框");
    expect(left).not.toContain('class="icon mic"');
    // 右侧只留截图 / 语音 / 发送；清空和多端协同收进盾牌，全局设置只在左下角导航
    expect(right).not.toContain('class="icon clear"');
    expect(right).not.toContain('class="icon multi"');
    expect(right).toContain('class="icon shot"');
    expect(right).toContain("@click.stop=\"shotToDraft\"");
    expect(right).toContain('class="icon mic"');
    expect(right).not.toContain('class="icon settings"');
    expect(right).not.toContain("route-chip");
  });
});

describe("🧠 忙碌提示 · 分档与等待时间", () => {
  it("需求准备、等待首段、思考链和正文分档，不再长期停在深度思考", () => {
    const src = read(DEV_TERM);
    expect(src).toContain("正在理解需求并启动任务");
    expect(src).toContain("任务已启动，等待模型返回内容");
    expect(src).toContain("模型正在思考，思路会持续显示");
    expect(src).toContain("正在极速生成中");
    expect(src).toContain("if (dev.reasonSeen)");
    expect(src).toContain("{{ busyText }}");
    expect(src).not.toContain("WebToExeLhm 正在深度思考，请稍后");
  });

  it("等多少秒看得见；超 30 秒按真实状态给出停止/换模型提示", () => {
    const src = read(DEV_TERM);
    expect(src).toContain('class="elapsed"');
    expect(src).toContain("{{ busySec }}s");
    // 30s 提示与 120s「疑似卡死」互斥：卡死优先，其余情况才落到 slowText
    expect(src).toContain('v-if="stuckHard"');
    expect(src).toContain('v-else-if="busySec >= 30"');
    expect(src).toContain("仍未收到模型内容，可停止后切换模型重试");
    expect(src).toContain("{{ slowText }}");
    expect(src).not.toContain("工具链还在跑，别关窗口");
    // 收工归零 + 卸载清定时器，别让秒表在后台空转
    expect(src).toContain("busySec.value = 0;");
    expect(src).toContain("onUnmounted(stopBusyTicker)");
  });

  it("超 120 秒仍无正文 → 疑似卡死，亮出一键停止（真机 P0-2 提示侧）", () => {
    const src = read(DEV_TERM);
    expect(src).toContain("busySec.value >= 120");
    expect(src).toContain("!dev.streamSeenText");
    expect(src).toContain("疑似卡死");
    expect(src).toContain("stopStuck");
    expect(src).toContain("立即停止");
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
