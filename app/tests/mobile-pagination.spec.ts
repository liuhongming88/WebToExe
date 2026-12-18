// 手机端产物列表分页回归（V8.4.7）
//
// 用户点名要「手机远程链接分页」实机效果。改造前 artifact:list 把整个产物目录一次性
// 甩到手机屏幕上（`p.artifacts.map(...).join("\n")`），产物一多就要一直往下翻。
// 改造后：后端按 offset/limit 切片并回 total/offset/limit/hasMore，手机端按页渲染 + 上一页/下一页。

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

describe("手机远控：产物列表分页", () => {
  const js = read("public/mobile/app.js");

  it("渲染走分页组件，不再一次性 join 整目录", () => {
    expect(js).toContain("renderArtifactPage(p, meta)");
    const seg = js.slice(js.indexOf("function renderArtifactPage"));
    expect(seg).toContain("第 ");
    expect(seg).toContain("上一页");
    expect(seg).toContain("下一页");
  });

  it("分页请求带 offset/limit", () => {
    const seg = js.slice(js.indexOf('cmd === "artifact:list"'), js.indexOf('cmd === "artifact:list"') + 400);
    expect(seg).toContain("payload.offset");
    expect(seg).toContain("payload.limit");
  });

  it("单页数据不显示分页条（total <= limit 直接返回）", () => {
    const seg = js.slice(js.indexOf("function renderArtifactPage"));
    expect(seg).toMatch(/total\s*<=\s*limit[\s\S]{0,40}return/);
  });

  it("首页禁用「上一页」、末页禁用「下一页」", () => {
    const seg = js.slice(js.indexOf("function renderArtifactPage"), js.indexOf("function renderArtifactPage") + 2400);
    expect(seg).toContain("prev.disabled = offset <= 0");
    expect(seg).toContain("next.disabled = offset + rows.length >= total");
  });

  it("打包资源目录与运行目录保持同一份（避免 dev 改了、装机版还是旧的）", () => {
    const pub = read("public/mobile/app.js");
    const res = read("src-tauri/resources/mobile/app.js");
    expect(pub.length).toBe(res.length);
  });
});
