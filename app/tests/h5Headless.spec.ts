// @vitest-environment jsdom
// P3 H5 无头断言：在 jsdom 里真实执行生成页的脚本 + 点击，验证行为而不只是结构。
import { describe, expect, it } from "vitest";
import { probeHtml } from "../src/stores/verify";

const PAGE = `<!doctype html>
<html>
<body>
  <div id="app">
    <button id="btn">0</button>
    <p id="tip">未点击</p>
  </div>
  <script>
    let count = 0;
    const btn = document.getElementById("btn");
    const tip = document.getElementById("tip");
    btn.addEventListener("click", () => {
      count += 1;
      btn.textContent = String(count);
      tip.textContent = count >= 2 ? "已点击两次" : "已点击";
    });
  </script>
</body>
</html>`;

function mount(html: string): void {
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? "";
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? "";
  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/gi, "");
  // 内联脚本通过 innerHTML 不会执行，这里显式求值（等价浏览器解析执行）
  new Function(script)();
}

describe("H5 无头浏览器断言（jsdom）", () => {
  it("生成页可执行、点击有反馈、状态可累积", () => {
    mount(PAGE);
    const btn = document.getElementById("btn") as HTMLButtonElement;
    const tip = document.getElementById("tip") as HTMLParagraphElement;
    expect(btn.textContent).toBe("0");
    btn.click();
    expect(btn.textContent).toBe("1");
    expect(tip.textContent).toBe("已点击");
    btn.click();
    expect(btn.textContent).toBe("2");
    expect(tip.textContent).toBe("已点击两次");
  });

  it("同一页面通过静态行为断言", () => {
    const r = probeHtml(PAGE);
    expect(r.ok).toBe(true);
  });

  it("未定义函数的页面在 jsdom 中会抛错（说明静态断言有必要）", () => {
    const broken = PAGE.replace('id="btn"', 'id="btn-missing"');
    expect(() => mount(broken)).toThrow();
    expect(probeHtml(broken).ok).toBe(false);
  });
});
