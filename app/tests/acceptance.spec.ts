// G21 验收清单单测：需求 → 3~6 条可核对项，编译/探针/源码逐条判定。
import { describe, expect, it } from "vitest";
import {
  buildAcceptance,
  checkAcceptance,
  type AcceptanceItem,
} from "../src/stores/acceptance";

describe("buildAcceptance · 需求转验收条目", () => {
  it("恒有编译与可启动两项，数量在 3~6 之间", () => {
    const items = buildAcceptance("写一个计算器");
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.length).toBeLessThanOrEqual(6);
    expect(items.map((i) => i.check)).toContain("build");
    expect(items.map((i) => i.check)).toContain("runs");
  });

  it("游戏需求生成计分 / 键盘 / 重开条目", () => {
    const items = buildAcceptance("做一个贪吃蛇游戏，有分数和重新开始按钮，方向键控制");
    const checks = items.map((i) => i.check);
    expect(checks).toContain("score");
    expect(checks).toContain("keyboard");
    expect(checks).toContain("restart");
    expect(items.length).toBeLessThanOrEqual(6);
  });

  it("must 项排在 should 项之前", () => {
    const items = buildAcceptance("做一个有分数、中文界面、重新开始按钮的小游戏");
    const firstShould = items.findIndex((i) => i.kind !== "must");
    if (firstShould >= 0) {
      expect(items.slice(firstShould).every((i) => i.kind !== "must")).toBe(true);
    }
  });

  it("H5 追加单文件离线项", () => {
    const items = buildAcceptance("做个数据大屏", { language: "html" });
    expect(items.map((i) => i.check)).toContain("single-file");
  });

  it("大屏需求生成数据真实性验收项（must）", () => {
    const items = buildAcceptance("做个销售数据大屏看板", { language: "html" });
    const d = items.find((i) => i.check === "dashboard-data");
    expect(d).toBeTruthy();
    expect(d?.kind).toBe("must");
  });

  it("空需求也至少给出编译/启动/占位三项", () => {
    const items = buildAcceptance("");
    const checks = items.map((i) => i.check);
    expect(checks).toEqual(expect.arrayContaining(["build", "runs", "no-placeholder"]));
  });
});

const base = (check: AcceptanceItem["check"], kind: "must" | "should" = "must"): AcceptanceItem => ({
  id: check,
  label: check,
  kind,
  check,
});

describe("checkAcceptance · 逐条核对", () => {
  it("编译失败 → build 项失败且整体不通过", () => {
    const rep = checkAcceptance([base("build")], { code: "", buildOk: false });
    expect(rep.ok).toBe(false);
    expect(rep.results[0].status).toBe("failed");
  });

  it("探针未运行（APK）→ runs 项跳过而不是失败", () => {
    const rep = checkAcceptance([base("runs")], { code: "", probeOk: undefined });
    expect(rep.results[0].status).toBe("skipped");
    expect(rep.ok).toBe(true);
    expect(rep.summary).toContain("跳过");
  });

  it("需求要计分但源码没有 → 验收不通过并给证据", () => {
    const rep = checkAcceptance([base("score")], {
      code: "int main(){ return 0; }",
    });
    expect(rep.ok).toBe(false);
    expect(rep.results[0].evidence).toContain("未找到计分");
  });

  it("源码含计分实现（更新 + 可见展示）→ 通过", () => {
    const rep = checkAcceptance([base("score")], {
      code: 'int score = 0; score += 10; std::cout << "得分" << score;',
    });
    expect(rep.ok).toBe(true);
  });

  it("只更新不展示 / 只展示不更新 → 均不通过", () => {
    expect(checkAcceptance([base("score")], { code: "int score = 0; score += 10;" }).ok).toBe(false);
    expect(checkAcceptance([base("score")], { code: "let score = 0; el.textContent = score;" }).ok).toBe(
      false,
    );
  });

  it("键盘检查命中 GetAsyncKeyState / keydown", () => {
    expect(checkAcceptance([base("keyboard")], { code: "GetAsyncKeyState(VK_LEFT);" }).ok).toBe(true);
    expect(
      checkAcceptance([base("keyboard")], { code: 'document.addEventListener("keydown", f)' }).ok,
    ).toBe(true);
    expect(checkAcceptance([base("keyboard")], { code: "int main(){}" }).ok).toBe(false);
  });

  it("单文件检查：本地外链资源判失败", () => {
    const bad = checkAcceptance([base("single-file")], {
      code: '<script src="./lib/chart.js"></script>',
    });
    expect(bad.ok).toBe(false);
    const good = checkAcceptance([base("single-file")], {
      code: '<script src="https://cdn.example.com/x.js"></script>',
    });
    expect(good.ok).toBe(true);
  });

  it("占位实现（TODO / 待实现）判失败", () => {
    expect(checkAcceptance([base("no-placeholder")], { code: "// TODO: 写逻辑" }).ok).toBe(false);
    expect(checkAcceptance([base("no-placeholder")], { code: "// 待实现" }).ok).toBe(false);
    expect(checkAcceptance([base("no-placeholder")], { code: "void f(){}" }).ok).toBe(true);
  });

  it("大屏源码缺数据来源/图例 → 数据真实性验收不通过", () => {
    const rep = checkAcceptance([base("dashboard-data")], {
      code: "<html><body><canvas></canvas></body></html>",
    });
    expect(rep.ok).toBe(false);
    expect(rep.results[0].evidence).toContain("缺");
  });

  it("大屏源码五要素齐全 → 数据真实性验收通过", () => {
    const full = `<!doctype html><html><head><title>销售大屏</title></head>
    <body><div id="chart"></div><script>
    var chart = echarts.init(document.getElementById('chart'));
    chart.setOption({ title:{text:'销售'}, legend:{data:['销量']}, series:[{type:'bar'}] });
    document.write('更新时间: 2026-11-24');
    document.write('数据来源: 本地 sales.json');
    </script></body></html>`;
    expect(checkAcceptance([base("dashboard-data")], { code: full }).ok).toBe(true);
  });

  it("should 项失败不影响整体通过", () => {
    const rep = checkAcceptance([base("build"), base("restart", "should")], {
      code: "int main(){}",
      buildOk: true,
    });
    expect(rep.results.find((r) => r.item.check === "restart")?.status).toBe("failed");
    expect(rep.ok).toBe(true);
    expect(rep.summary).toContain("1/2");
  });

  it("摘要包含通过数与未通过项", () => {
    const rep = checkAcceptance([base("build"), base("score")], {
      code: "int main(){}",
      buildOk: true,
    });
    expect(rep.summary).toContain("1/2");
    expect(rep.summary).toContain("未通过");
  });
});
