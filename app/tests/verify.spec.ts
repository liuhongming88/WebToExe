// P3 行为验证单测：C++ 运行探针（IPC mock）+ H5 静态行为断言
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  impl: (async () => ({})) as (...args: unknown[]) => unknown,
  artifacts: (async () => [] as unknown[]) as (...args: unknown[]) => unknown,
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    runExeProbe: (...args: unknown[]) => h.impl(...args),
    listArtifacts: (...args: unknown[]) => h.artifacts(...args),
  },
}));

import { acceptBuild, probeCpp, probeHtml } from "../src/stores/verify";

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

describe("acceptBuild · 产物验收", () => {
  const goodExe = { name: "app.exe", path: "D:/proj/dist/app.exe", bytes: 1024, modifiedMs: 2 };
  const probeOk = {
    exitCode: 0,
    timedOut: false,
    stdout: "hello",
    stderr: "",
    durationMs: 30,
    interactive: false,
    inputSent: false,
    instantExit: false,
    pid: 1,
  };

  beforeEach(() => {
    h.artifacts = async () => [goodExe];
    h.impl = async () => probeOk;
  });

  it("产物存在、非空、可正常退出 → 通过", async () => {
    const r = await acceptBuild({ root: "D:/proj", outputPath: "D:/proj/dist/app.exe", language: "cpp" });
    expect(r.ok).toBe(true);
    expect(r.artifactPath).toBe(goodExe.path);
    expect(r.summary).toContain("可运行");
  });

  it("dist 下没有任何产物 → 失败（编译成功不等于产物可用）", async () => {
    h.artifacts = async () => [];
    const r = await acceptBuild({ root: "D:/proj" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("找不到任何产物文件");
  });

  it("产物 0 字节 → 失败", async () => {
    h.artifacts = async () => [{ ...goodExe, bytes: 0 }];
    const r = await acceptBuild({ root: "D:/proj" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("0 字节");
  });

  it("产物启动即崩溃（退出码非 0）→ 失败", async () => {
    h.impl = async () => ({ ...probeOk, exitCode: 1, stdout: "", stderr: "boom" });
    const r = await acceptBuild({ root: "D:/proj", code: "int main(){return 1;}" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("异常退出");
  });

  it("产物异常秒退 → 失败", async () => {
    h.impl = async () => ({ ...probeOk, exitCode: 0, instantExit: true });
    const r = await acceptBuild({ root: "D:/proj", code: "int main(){return 0;}" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("秒退");
  });

  it("GUI 程序超时驻留 → 通过（窗口正常开着）", async () => {
    h.impl = async () => ({ ...probeOk, exitCode: null, timedOut: true, durationMs: 1500 });
    const r = await acceptBuild({
      root: "D:/proj",
      code: "int WinMain(){ while(GetMessage(&m,0,0,0)){} return 0; }",
    });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("窗口程序正常驻留");
  });

  it("控制台程序超时未退出（交互/常驻）→ 通过但标注原因", async () => {
    h.impl = async () => ({ ...probeOk, exitCode: null, timedOut: true });
    const r = await acceptBuild({ root: "D:/proj", code: "int main(){ std::cin.get(); }" });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("超时未退出");
  });

  it("探针通道异常 → 降级为仅校验存在与非空，不否定编译成果", async () => {
    h.impl = async () => {
      throw new Error("ipc down");
    };
    const r = await acceptBuild({ root: "D:/proj", code: "int main(){return 0;}" });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("探针不可用");
  });

  it("产物目录读取失败 → 跳过验收而非误判失败", async () => {
    h.artifacts = async () => {
      throw new Error("nope");
    };
    const r = await acceptBuild({ root: "D:/proj" });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("跳过");
  });

  it("H5：结构损坏时验收失败", async () => {
    h.artifacts = async () => [{ name: "index.html", path: "D:/proj/dist/index.html", bytes: 512, modifiedMs: 1 }];
    const r = await acceptBuild({ root: "D:/proj", language: "html", code: `<div id="a"></div>` });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("H5");
  });

  it("H5：结构完整时验收通过", async () => {
    h.artifacts = async () => [{ name: "index.html", path: "D:/proj/dist/index.html", bytes: 512, modifiedMs: 1 }];
    const r = await acceptBuild({ root: "D:/proj", language: "html", code: GOOD_HTML });
    expect(r.ok).toBe(true);
  });

  it("语言残留：language=html 但源码是纯 C++ → 走 exe 探针而非 H5 假失败", async () => {
    h.artifacts = async () => [goodExe];
    h.impl = async () => probeOk;
    const cpp = `#include <iostream>\nint main(){ std::cout << "hi"; return 0; }`;
    const r = await acceptBuild({
      root: "D:/proj",
      outputPath: "D:/proj/dist/app.exe",
      language: "html",
      code: cpp,
    });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("可运行");
    expect(r.summary).not.toContain("H5");
  });

  it("语言残留：language=html 但源码是 Python → 不报 H5 假失败", async () => {
    h.artifacts = async () => [goodExe];
    h.impl = async () => probeOk;
    const py = `def main():\n    print("hi")\n\nmain()`;
    const r = await acceptBuild({
      root: "D:/proj",
      outputPath: "D:/proj/dist/app.exe",
      language: "html",
      code: py,
    });
    expect(r.ok).toBe(true);
    expect(r.summary).not.toContain("H5");
  });
});
