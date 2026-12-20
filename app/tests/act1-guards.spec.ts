// V8.4 第一幕真机验收（2026-11-19 04:38~04:41）暴露的四条硬伤的回归契约：
//   B1 缝合通道无超时 → 卡在「正在缝合…」134 行日志后再无输出（2 分钟死锁）
//   B2 1.0 KB 网页碎片被当成完整 HTML 推进编译链
//   B3 自愈把豆包的输入框选择器写成了别的站点/裸 textarea，越修越坏
//   B4 日志写「8 秒」而真实阈值是 20 秒（文案与代码漂移）
//   B5 豆包已开始输出（首字 12s、+143 字）却因「输入框没清空」被判发送失败
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("B1 缝合通道前端闸门", () => {
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts");

  it("定义了缝合通道超时常量", () => {
    expect(agent).toMatch(/const REFINE_TIMEOUT_MS = \d+_?\d*;/);
  });

  it("refineCode 走 withTimeout 而不是裸 await", () => {
    const idx = agent.indexOf("async refineCode(rawCode: string)");
    expect(idx).toBeGreaterThan(0);
    const seg = agent.slice(idx, idx + 1600);
    expect(seg).toContain("withTimeout(api.refineCode(raw)");
    expect(seg).not.toContain("await api.refineCode(raw);");
    expect(seg).toContain("REFINE_TIMEOUT_MS");
  });
});

describe("B2 网页碎片的体积/结构下限", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("HTML 分支在闭合与噪声校验之后还有碎片下限", () => {
    const idx = bridge.indexOf("function validateCode(code)");
    const seg = bridge.slice(idx, idx + 2200);
    expect(seg).toContain("siteUiNoise(code)");
    expect(seg).toContain("判为网页碎片不是产物");
  });

  it("下限判据是「体积小且没有任何可视结构」", () => {
    const idx = bridge.indexOf("判为网页碎片不是产物");
    const seg = bridge.slice(Math.max(0, idx - 600), idx + 200);
    expect(seg).toContain("(style|script|canvas|svg|table|video|img)");
    expect(seg).toMatch(/len < \d+/);
  });
});

describe("B3 自愈跨站点污染守卫", () => {
  const rust = src("src-tauri/src/commands/brain.rs");

  it("有 foreign_site_conflict 守卫并在落盘前调用", () => {
    expect(rust).toContain("fn foreign_site_conflict(");
    const idx = rust.indexOf("fn heal_selector(");
    const seg = rust.slice(idx, idx + 2600);
    expect(seg).toContain("foreign_site_conflict(&site_id, &new_selector)");
    expect(seg.indexOf("foreign_site_conflict(&site_id")).toBeLessThan(
      seg.indexOf("save_adapter_override"),
    );
  });

  it("守卫覆盖四个内置站点的标识词", () => {
    const idx = rust.indexOf("fn foreign_site_conflict(");
    const seg = rust.slice(idx, idx + 900);
    for (const t of ["doubao", "deepseek", "qianwen", "kimi"]) {
      expect(seg).toContain(`"${t}"`);
    }
  });
});

describe("B4 强制抓取日志文案与真实阈值同源", () => {
  const layout = src("src/components/layout/MainLayout.vue");

  it("日志里的秒数由 FORCE_EXTRACT_IDLE_MS 计算，不再硬编码 8 秒", () => {
    expect(layout).toContain("FORCE_EXTRACT_IDLE_MS / 1000");
    expect(layout).not.toContain("网页 8 秒无新代码");
  });
});

describe("B5 发送确认不止依赖输入框清空", () => {
  const bridge = src("src-tauri/scripts/web_ai_bridge.js");

  it("waitCleared 同时接受「回复区已增长」作为发送成功信号", () => {
    const idx = bridge.indexOf("const waitCleared = function");
    const seg = bridge.slice(idx, idx + 900);
    expect(seg).toContain("replyGrewAfterFill()");
    expect(seg).toContain("cleared(el)");
  });
});

describe("B6 产物截断不再直接判失败", () => {
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts");

  it("截断分支会自动补要而不是只提示重试", () => {
    const idx = agent.indexOf('if (msg.includes("截断"))');
    expect(idx).toBeGreaterThan(0);
    const seg = agent.slice(idx, idx + 2400);
    expect(seg).toContain("truncRepairCount");
    expect(seg).toContain("resumeTail = code");
    expect(seg).toContain("sendRepair(");
    expect(seg).toContain("直接从截断处继续输出剩余代码");
  });

  it("补要上限 2 次，超限才交回用户", () => {
    const idx = agent.indexOf('if (msg.includes("截断"))');
    const seg = agent.slice(idx, idx + 2400);
    expect(seg).toContain("this.truncRepairCount < 2");
    expect(seg).toContain("自动补要");
  });

  it("续写片段会拼回锚点而不是被当成新页面", () => {
    const idx = agent.indexOf("if (this.resumeTail)");
    expect(idx).toBeGreaterThan(0);
    const seg = agent.slice(idx, idx + 1200);
    // 续写片段必须「锚点在前、新增在后」拼回，只锁顺序不锁局部变量名。
    // agent.ts 接线层调用 mergeResumeTail（行为在 utils/agentWebFlow.ts 已由
    // agent-flow-pure.spec.ts 锁行为面），这里只锁调用存在与拼接函数导入。
    expect(seg).toContain("mergeResumeTail(");
    expect(seg).toContain("mergedRes");
  });

  it("新任务开始时清零补要状态", () => {
    expect(agent).toContain("this.truncRepairCount = 0;");
    expect(agent).toContain('this.resumeTail = "";');
  });
});
