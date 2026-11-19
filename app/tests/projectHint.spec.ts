// 项目命名回归（V8.3.3）
//
// 真机实测产物叫 `并运行一遍验证.exe`：需求是
// 「@Coder 写一个 C++ 控制台 Hello World，编译成 exe 并运行一遍验证」，
// 旧逻辑先把动词剔掉、再取最长片段，结果「怎么验收」压过了「做什么东西」。
// 用户拿到这种名字根本认不出是什么。
import { describe, expect, it } from "vitest";
import { extractProjectHint } from "../src/stores/project";

describe("extractProjectHint 不再把验收短语当项目名", () => {
  it("英文专名优先：Hello World → Hello_World（多 token 用下划线连接，避免 snake_v2 被吞成 snakev2）", () => {
    const n = extractProjectHint("@Coder 写一个 C++ 控制台 Hello World，编译成 exe 并运行一遍验证");
    expect(n).toBe("Hello_World");
  });

  it("snake_v2 / snake-exe 这类带分隔符的英文原名原样保留", () => {
    const n = extractProjectHint("@Coder 用 g++ 编译出 snake_v2.exe");
    // snake_v2 是一个 token（保留 _），exe 被 TECH_NOISE 过滤
    expect(n).toBe("snake_v2");
  });

  it("绝不出现「并运行一遍验证」这类动作短语", () => {
    const cases = [
      "写个计算器，编译成 exe 并运行一遍验证",
      "做一个贪吃蛇，打包并测试通过",
      "生成一个看板，编译后确认没有报错",
    ];
    for (const c of cases) {
      expect(extractProjectHint(c)).not.toMatch(/并运行|验证|编译|测试通过|确认/);
    }
  });

  it("中文产品名依旧正确（贪吃蛇小游戏）", () => {
    expect(extractProjectHint("做一个贪吃蛇小游戏，网页版，深色科技风，键盘方向键控制")).toContain("贪吃蛇");
  });

  it("带产品后缀的中文名优先于最长片段", () => {
    expect(extractProjectHint("做一个销售数据大屏看板，用假数据")).toContain("看板");
  });

  it("空需求不报错", () => {
    expect(extractProjectHint("")).toBe("");
  });

  it("纯技术碎片不会被当成名字", () => {
    expect(extractProjectHint("写个 cpp")).not.toBe("cpp");
  });
});
