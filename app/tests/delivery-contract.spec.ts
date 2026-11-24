import { describe, expect, it } from "vitest";
import {
  buildDeliverySpec,
  carrierMismatch,
  falseSummaryDetect,
  dashboardGaps,
  type Carrier,
} from "../src/utils/deliverySpec";

describe("交付路由契约 DRC：载体决策", () => {
  it("数据大屏看板 → 载体 html（不是 cpp）", () => {
    const s = buildDeliverySpec("做一个销售数据大屏看板");
    expect(s.deliverable).toBe("dashboard");
    expect(s.carrier).toBe("html");
  });

  it("大屏只要没点名原生语言，即使语言字段残留 cpp，也回 html", () => {
    const s = buildDeliverySpec("做一个监控大屏", { language: "cpp" });
    expect(s.deliverable).toBe("dashboard");
    expect(s.carrier).toBe("html");
  });

  it("用户明确点名 C++ 原生窗口程序 → 载体 cpp", () => {
    const s = buildDeliverySpec("用 C++ 写个 Win32 窗口计算器", { language: "cpp", uiType: "gui" });
    expect(s.carrier).toBe("cpp");
  });

  it("普通网页 / H5 → 载体 html", () => {
    expect(buildDeliverySpec("写一个官网首页").carrier).toBe("html");
  });
});

describe("交付路由契约 DRC：载体一致性（把错误关进笼子）", () => {
  it("契约 html 但产物只有 main.cpp → 判 CARRIER_MISMATCH", () => {
    const v = carrierMismatch("html", ["out/main.cpp", "out/main.h"]);
    expect(v?.code).toBe("CARRIER_MISMATCH");
  });

  it("契约 html 且产物有 index.html → 不违规", () => {
    expect(carrierMismatch("html", ["out/index.html", "out/app.js"])).toBeNull();
  });

  it("契约 cpp 且产物有 main.cpp → 不违规", () => {
    expect(carrierMismatch("cpp", ["out/main.cpp"])).toBeNull();
  });
});

describe("交付路由契约 DRC：假成功检测", () => {
  it("小结说未生成代码，但产物非空 → 判 FALSE_SUMMARY", () => {
    const v = falseSummaryDetect("分析已完成，未生成新代码", ["out/main.cpp"]);
    expect(v?.code).toBe("FALSE_SUMMARY");
  });

  it("小结正常、无产物 → 不判假成功", () => {
    expect(falseSummaryDetect("已交付", [])).toBeNull();
  });
});

describe("交付路由契约 DRC：大屏五要素", () => {
  const full = `
    <!doctype html><html><head><title>销售大屏</title></head>
    <body><div id="chart"></div><script>
    var chart = echarts.init(document.getElementById('chart'));
    chart.setOption({ title:{text:'销售'}, legend:{data:['销量']}, series:[{type:'bar'}], tooltip:{} });
    document.write('更新时间: 2026-11-24');
    document.write('数据来源: 本地 sales.json');
    </script></body></html>`;

  it("完整大屏五要素齐全 → 无缺口", () => {
    expect(dashboardGaps(full)).toEqual([]);
  });

  it("缺标题/时间/图例/数据来源 → 逐项报缺口", () => {
    const bare = "<html><body><canvas></canvas></body></html>";
    const gaps = dashboardGaps(bare);
    expect(gaps.length).toBeGreaterThanOrEqual(4);
    expect(gaps).toContain("缺标题");
    expect(gaps).toContain("缺时间标注");
    expect(gaps).toContain("缺图例/数据序列");
    expect(gaps).toContain("缺数据来源说明");
  });
});
