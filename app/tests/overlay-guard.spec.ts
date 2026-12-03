// 原生 Webview 是 HWND，永远盖住同矩形 HTML（z-index 无效）：
// 全屏遮罩类弹层打开时必须调 webchat.setOverlay 收起网页，否则被压住看不见。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function src(rel: string): string {
  return readFileSync(resolve(__dirname, rel), "utf8");
}

const CASES: Array<[string, string]> = [
  ["开机/首启智能引导", "../src/components/common/OnboardingOverlay.vue"],
  ["功能引导", "../src/components/common/FeatureGuide.vue"],
  ["预算上限拍板", "../src/components/common/BudgetCapDialog.vue"],
  ["安全红线冻结", "../src/components/common/RedlineAlert.vue"],
  ["风险确认", "../src/components/common/RiskGuard.vue"],
  ["键鼠审批", "../src/components/common/SecurityGate.vue"],
  ["Diff 审阅", "../src/components/code/DiffReviewModal.vue"],
  ["命令面板", "../src/components/code/CommandPalette.vue"],
  ["文件预览", "../src/components/common/FilePreviewHost.vue"],
  ["站点切换", "../src/components/workbench/SiteSwitcherModal.vue"],
  ["澄清弹窗", "../src/components/workbench/ClarifyModal.vue"],
];

describe("全屏弹层必须收起原生 Webview", () => {
  it.each(CASES)("%s 已接入 setOverlay", (_name, rel) => {
    expect(src(rel)).toContain("setOverlay(");
  });
});
