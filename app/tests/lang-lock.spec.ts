// 真机 21:52：需求"写一个倒计时时钟，单文件 HTML"被磁盘遗留的 cpp 源码反向否决，
// 流水线判成 cpp17 → 平台去调 g++ 编译一段 HTML。需求文本必须优先于磁盘残留。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("产物语言：需求优先于磁盘残留", () => {
  const build = src("src/stores/build.ts");

  it("先从需求文本判定网页意图", () => {
    expect(build).toContain("const wantsWeb");
    expect(build).toMatch(/单文件|浏览器/);
  });

  it("网页意图命中时锁定 web_exe，不再被 src/ 里的 cpp/py 覆盖", () => {
    const seg = build.slice(build.indexOf("const wantsWeb"), build.indexOf("需求明确是网页产物"));
    expect(seg).toContain('type = "web_exe"');
  });

  it("磁盘判定被收进 else 分支（只对非网页意图生效）", () => {
    const seg = build.slice(build.indexOf("const wantsWeb"), build.indexOf("const wantsWeb") + 900);
    expect(seg).toContain("} else {");
    expect(seg).toContain("readProjectSources");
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
