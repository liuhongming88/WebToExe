// 断点续写拼接：平台把模型补的「剩余部分」接到已生成前缀后面。
// 这里只测纯函数，覆盖模型最常犯的三种偏差：自带围栏、重复断点行、无重叠直接粘。
import { describe, expect, it } from "vitest";
import { stitchContinuation } from "../src/stores/devmode";

describe("断点续写拼接 stitchContinuation", () => {
  it("剥掉模型自带的 ``` 围栏", () => {
    expect(stitchContinuation("<div>a</div>", "```html\n<div>b</div>\n```")).toBe(
      "<div>a</div>\n<div>b</div>",
    );
  });

  it("按最长重叠消重，断点行不会重复", () => {
    const prefix = '<div class="kpi">营收 1,280,000</div><div class="kpi">订单 3,204</div>';
    const tail = '<div class="kpi">订单 3,204</div>';
    expect(stitchContinuation(prefix, `${tail}\n<div class="kpi">新增 88</div>`)).toBe(
      `${prefix}\n<div class="kpi">新增 88</div>`,
    );
  });

  it("无重叠时补换行，避免标签或语句粘连", () => {
    expect(stitchContinuation("</section>", "<footer>x</footer>")).toBe(
      "</section>\n<footer>x</footer>",
    );
  });

  it("片段为空（或只有围栏）时原样返回前缀", () => {
    expect(stitchContinuation("<html>", "```\n```")).toBe("<html>");
    expect(stitchContinuation("<html>", "   ")).toBe("<html>");
  });

  it("短重叠（< 24 字符）不消重，防止吃掉真实代码", () => {
    expect(stitchContinuation("a</div>", "</div>b")).toBe("a</div>\n</div>b");
  });
});
