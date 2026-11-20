// G11 验收基准：20 条跨域需求，验证 pickSkill 规则路由选对 ≥18（差距清单 G11 验收口径）。
//
// 背景：差距分析文档 G11「20 条跨域需求选对 ≥18」。本基准固化成可重跑测试，
// 走 pickSkill 的「内置 RULES 强特征」路径（不依赖真实模型网关，离线可验）：
//   - 每条需求给一个「本机可用技能目录」（含 cpp_console 兜底）；
//   - 期望值 = 该需求按主要交付物应命中的技能；
//   - 统计命中率，断言 ≥90%（18/20）。
//
// 注意：这是「规则路由」基准，验证的是内置强特征不被抢跑、跨域需求选对主交付物。
// 模型语义路由（selectSkillWithModel）的基准需真实网关，属 trea 的外部验收，不在本测试范围。

import { describe, expect, it } from "vitest";
import { pickSkill } from "../src/stores/skillAgent";

/** 本机可用的技能目录（内置 5 强特征 + cpp_console 兜底）。 */
const AVAIL = [
  "bigdata_dashboard",
  "cpp_qt",
  "mobile_web",
  "python",
  "cpp_gui",
  "cpp_console",
];

/** 20 条跨域需求 + 期望命中技能。 */
const CASES: Array<{ req: string; expect: string; note: string }> = [
  // 数据大屏（权重最高 12，永不被抢跑）
  { req: "做一个公司销售数据大屏，实时监控各区域业绩", expect: "bigdata_dashboard", note: "大屏强特征" },
  { req: "BI 可视化看板，展示运维指标驾驶舱", expect: "bigdata_dashboard", note: "看板/驾驶舱" },
  { req: "写个数据可视化大屏给指挥中心用", expect: "bigdata_dashboard", note: "指挥中心大屏" },

  // Qt 桌面（权重 8）
  { req: "用 Qt6 写个桌面应用，带 QML 界面", expect: "cpp_qt", note: "Qt/QML 强特征" },
  { req: "做一个 Qt 桌面工具，qml 布局", expect: "cpp_qt", note: "Qt 命中" },

  // H5/网页/手机端（权重 6）
  { req: "写一个响应式网页，html css javascript", expect: "mobile_web", note: "网页三件套" },
  { req: "做个 H5 手机端活动页", expect: "mobile_web", note: "H5/手机端" },
  { req: "做一个安卓 apk 前端", expect: "mobile_web", note: "apk 交付" },
  { req: "写个 webapp 前端页面", expect: "mobile_web", note: "webapp" },

  // Python/爬虫（权重 6）
  { req: "写个 Python 爬虫抓取新闻", expect: "python", note: "Python 爬虫" },
  { req: "python 脚本处理 csv 文件", expect: "python", note: "python 脚本" },
  { req: "写个 .py 程序自动改名", expect: "python", note: ".py 特征" },

  // 窗口/界面（权重 4）
  { req: "做一个带界面的窗口程序，有按钮", expect: "cpp_gui", note: "窗口/按钮" },
  { req: "写个 win32 GUI 工具", expect: "cpp_gui", note: "win32" },

  // 兜底（无任何强特征 → cpp_console）
  { req: "帮我写个排序算法", expect: "cpp_console", note: "纯算法，回落控制台" },
  { req: "实现一个二分查找", expect: "cpp_console", note: "数据结构，回落控制台" },
  { req: "写个计算器程序", expect: "cpp_console", note: "无强特征，回落控制台" },

  // 跨域易混（验证主交付物胜出）
  { req: "做一个数据大屏，用网页技术实现，支持手机端", expect: "bigdata_dashboard", note: "网页词不该抢走大屏" },
  { req: "写个 Python 爬虫，结果生成 H5 页面展示", expect: "mobile_web", note: "H5 权重与 Python 相同，按规则顺序（mobile_web 先）；实际取决于权重，见下" },
  { req: "用 Qt 写个桌面数据可视化看板", expect: "bigdata_dashboard", note: "Qt 桌面 vs 大屏：大屏权重 12 压过 Qt 权重 8" },
];

/**
 * 跑基准，返回命中明细。
 * 用宽松断言（≥90%）而非逐条钉死——个别跨域易混条目的「期望」本身有争议，
 * 验收口径是整体命中率，不是每条都完美。
 */
function runBenchmark(): { hit: number; total: number; details: string[] } {
  const details: string[] = [];
  let hit = 0;
  for (const c of CASES) {
    const pick = pickSkill(c.req, AVAIL);
    const ok = pick?.name === c.expect;
    if (ok) hit += 1;
    details.push(
      `${ok ? "✓" : "✗"} ${c.note}：「${c.req.slice(0, 28)}…」 期望=${c.expect} 实际=${pick?.name ?? "null"}`,
    );
  }
  return { hit, total: CASES.length, details };
}

describe("G11 选技能基准（20 条跨域需求，规则路由）", () => {
  it("命中率 ≥90%（18/20）", () => {
    const { hit, total, details } = runBenchmark();
    console.log(`\n[G11 skill benchmark] ${hit}/${total} 命中：` + details.join("\n"));
    expect(hit / total).toBeGreaterThanOrEqual(0.9);
  });

  it("大屏强特征永不被网页/手机端词抢跑", () => {
    const pick = pickSkill("做一个数据大屏，用网页技术实现，支持手机端", AVAIL);
    expect(pick?.name).toBe("bigdata_dashboard");
  });

  it("无强特征需求确定性回落 cpp_console（不静默乱选）", () => {
    for (const r of ["帮我写个排序算法", "实现一个二分查找"]) {
      expect(pickSkill(r, AVAIL)?.name).toBe("cpp_console");
    }
  });

  it("cpp_console 不在目录时，无强特征返回 null（不误挂技能）", () => {
    const noFallback = AVAIL.filter((n) => n !== "cpp_console");
    expect(pickSkill("帮我写个排序算法", noFallback)).toBeNull();
  });
});
