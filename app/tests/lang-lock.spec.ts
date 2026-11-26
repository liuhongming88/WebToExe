// 真机 21:52：需求"写一个倒计时时钟，单文件 HTML"被磁盘遗留的 cpp 源码反向否决，
// 流水线判成 cpp17 → 平台去调 g++ 编译一段 HTML。需求文本必须优先于磁盘残留。
// 2026-11-26 打地鼠：残留 main.cpp 是「缺依赖清单」占位报错，旧逻辑把它编译成 exe；
// 现在统一交给 DRC 的 decidePipeline 锁流水线。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("产物语言：需求优先于磁盘残留", () => {
  const build = src("src/stores/build.ts");

  it("流水线统一由 DRC 载体契约决定", () => {
    expect(build).toContain("decidePipeline");
    expect(build).toContain("readProjectSources");
  });

  it("磁盘源码只作为一致性校正输入，不再单独决定 cpp17", () => {
    // 旧实现：hasCpp && !hasPy → cpp17（残留 cpp 能反向否决网页需求）
    expect(build).not.toContain('hasCpp && !hasPy\n                ? "cpp17"');
    // 新实现把磁盘结果打包成 disk 交给 decidePipeline
    expect(build).toMatch(/disk\.cpp\s*=\s*files\.some/);
  });
});

describe("网页附件说明按真实语言生成（不再写死 C++）", () => {
  const app = src("src-tauri/src/commands/app.rs");

  it("有语言探测函数", () => {
    expect(app).toContain("fn detect_prompt_lang");
  });

  it("附件说明按 html / python / cpp 分支", () => {
    const seg = app.slice(app.indexOf("let instruction = match detect_prompt_lang"));
    expect(seg).toContain("```html");
    expect(seg).toContain("```python");
  });
});
