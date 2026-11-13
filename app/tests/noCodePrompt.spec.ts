// 阻断级 Bug 修复验证 · noCodePrompt 按目标语言动态生成：
//   H5 任务必须强制「只输出 ```html 代码块」，绝不再写死 C++（否则右侧已有完整 HTML
//   仍被判「没吐代码」并收到误导指令，反复重试永远抓不到）。
import { describe, expect, it } from "vitest";
import { noCodePrompt } from "../src/stores/agent";

describe("noCodePrompt · 按目标语言动态生成纠正指令", () => {
  it("H5 任务强制 ```html（含完整 </html> 闭合提示）", () => {
    const p = noCodePrompt("html");
    expect(p).toContain("```html");
    expect(p).not.toContain("```cpp");
    expect(p).toContain("</html>");
  });

  it("H5 变体（h5）同样强制 ```html", () => {
    const p = noCodePrompt("h5");
    expect(p).toContain("```html");
    expect(p).not.toContain("```cpp");
  });

  it("Python 任务强制 ```python", () => {
    const p = noCodePrompt("python");
    expect(p).toContain("```python");
    expect(p).not.toContain("```cpp");
    expect(p).not.toContain("```html");
  });

  it("C++ 任务默认 ```cpp（不变行为）", () => {
    for (const lang of ["cpp", "c++", undefined, ""]) {
      const p = noCodePrompt(lang);
      expect(p).toContain("```cpp");
    }
  });

  it("任何语言都不再出现「只输出 cpp 误导 H5」的交叉污染", () => {
    // 关键回归：H5 与 C++ 的指令必须严格隔离
    expect(noCodePrompt("html")).not.toBe(noCodePrompt("cpp"));
  });
});
