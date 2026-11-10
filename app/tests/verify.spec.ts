// P3 行为验证单测：C++ 运行探针（IPC mock）+ H5 静态行为断言
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  impl: (async () => ({})) as (...args: unknown[]) => unknown,
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: { runExeProbe: (...args: unknown[]) => h.impl(...args) },
}));

import { probeCpp, probeHtml } from "../src/stores/verify";

const GOOD_HTML = `<!doctype html>
<html>
<body>
  <ul id="list"></ul>
  <button id="add" onclick="addItem()">添加</button>
  <script>
    function addItem() {
      document.getElementById("list").innerHTML = "<li>1</li>";
    }
    document.getElementById("add").addEventListener("click", addItem);
  </script>
</body>
</html>`;

describe("probeCpp · 运行探针", () => {
  beforeEach(() => {
    h.impl = async () => ({});
  });

  it("退出码 0 且有正常输出 → ok", async () => {
    h.impl = async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: "hello",
      stderr: "",
      durationMs: 120,
      interactive: false,
      inputSent: false,
      instantExit: false,
    });
    const r = await probeCpp("dist/app.exe");
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("运行正常");
  });

  it("超时 / 异常秒退 / 非 0 退出码 → 不通过", async () => {
    h.impl = async () => ({
      exitCode: null,
      timedOut: true,
      stdout: "",
      stderr: "",
      durationMs: 3000,
      interactive: false,
      inputSent: false,
      instantExit: false,
    });
    expect((await probeCpp("dist/app.exe")).ok).toBe(false);

    h.impl = async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
      durationMs: 20,
      interactive: false,
      inputSent: false,
      instantExit: true,
    });
    const r = await probeCpp("dist/app.exe");
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("异常秒退");
  });

  it("探针本身抛错 → 收敛为 ok=false", async () => {
    h.impl = () => {
      throw new Error("exe 不存在");
    };
    const r = await probeCpp("dist/none.exe");
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("探针执行失败");
  });
});

describe("probeHtml · H5 静态行为断言", () => {
  it("结构完整 + DOM 引用 + 事件处理器都合法 → 通过", () => {
    const r = probeHtml(GOOD_HTML);
    expect(r.ok).toBe(true);
    expect(r.assertions.every((a) => a.ok)).toBe(true);
  });

  it("getElementById 引用不存在的 id → 失败并指出 id", () => {
    const bad = GOOD_HTML.replace('id="list"', 'id="list2"');
    const r = probeHtml(bad);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("list");
  });

  it("内联 onclick 调用未定义函数 → 失败", () => {
    const bad = GOOD_HTML.replace('onclick="addItem()"', 'onclick="missingFn()"');
    const r = probeHtml(bad);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("missingFn");
  });

  it("缺少 html/body 根节点 → 失败", () => {
    const r = probeHtml(`<div id="a"></div><script>const a=1;</script>`);
    expect(r.ok).toBe(false);
    const failed = r.assertions.filter((a) => !a.ok).map((a) => a.name);
    expect(failed).toEqual(expect.arrayContaining(["html-root", "body"]));
  });
});
