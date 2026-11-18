// 纠正指令语言回归（V8.3.5）
//
// 真机实测：用户从 C++ 任务切到「生成一份 PDF 报告」，平台没抓到代码块后回传的纠正指令
// 仍是「只输出 ```cpp 代码块」——因为取的是当前技能语言（技能还停在 C++）。
// 网页 AI 收到后直接回「错误：你没有输出代码块…只输出 ```cpp」，三轮全空。
// 纠正指令的语言必须按「本次任务」定，不能按「当前技能」定。
import { describe, expect, it } from "vitest";
import { noCodePrompt, webPromptLang } from "../src/stores/agent";

describe("webPromptLang 按本次任务定语言", () => {
  it("PDF 报告任务 → html（不是当前技能的 cpp）", () => {
    expect(webPromptLang({ language: "cpp", ui_type: "" }, "cpp", "帮我生成一份 PDF 报告")).toBe("html");
  });

  it("交付形态是 web/dashboard → html", () => {
    expect(webPromptLang({ language: "cpp", ui_type: "web" }, "cpp", "做个页面")).toBe("html");
    expect(webPromptLang({ language: "", ui_type: "dashboard" }, "cpp", "做个看板")).toBe("html");
  });

  it("纯 C++ 任务仍走 cpp", () => {
    expect(webPromptLang({ language: "cpp", ui_type: "console" }, "cpp", "写个 C++ Hello World")).toBe("cpp");
  });

  it("意图语言缺失时回退技能语言", () => {
    expect(webPromptLang(null, "python", "写个脚本")).toBe("python");
  });
});

describe("noCodePrompt 的语言分支", () => {
  it("html 要求 html 代码块", () => {
    expect(noCodePrompt("html")).toContain("```html");
    expect(noCodePrompt(" h5 ")).toContain("```html");
  });

  it("python 要求 python 代码块", () => {
    expect(noCodePrompt("python")).toContain("```python");
    expect(noCodePrompt("PY")).toContain("```python");
  });

  it("其余回退 cpp", () => {
    expect(noCodePrompt("cpp")).toContain("```cpp");
    expect(noCodePrompt(undefined)).toContain("```cpp");
  });
});
