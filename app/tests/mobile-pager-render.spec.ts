// @vitest-environment jsdom
// 手机端产物分页「真实渲染」验证（V8.4.7）
//
// 前面 mobile-pagination.spec.ts 只做源码断言，证明不了翻页条真的渲染出来。
// 这里把 app.js 里真实的 renderArtifactPage 函数源码抽出来，套最小依赖（addMsg 等），
// 在真实 jsdom DOM 上跑一遍，断言页码文案、按钮禁用态、点「下一页」发出的 offset。
//
// 后端契约已用真实网关 WebSocket 实测（total=21 / offset 0·5·20 / hasMore 正确）。

import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "..");
const js = readFileSync(resolve(root, "public/mobile/app.js"), "utf8");

/** 从真实源码里截出 renderArtifactPage（到下一个两空格缩进的 function 为止） */
function extractRenderFn(): string {
  const start = js.indexOf("function renderArtifactPage(p, meta)");
  if (start < 0) throw new Error("app.js 里找不到 renderArtifactPage");
  const rest = js.slice(start);
  const endIdx = rest.indexOf("\n  function ");
  return endIdx > 0 ? rest.slice(0, endIdx) : rest;
}

const FN_SRC = extractRenderFn();

type Ctx = {
  requestArtifactPage: ReturnType<typeof vi.fn>;
  artPage: { offset: number; limit: number; total: number };
};

function build() {
  const stream = document.createElement("div");
  document.body.innerHTML = "";
  document.body.appendChild(stream);

  const calls: Ctx = { requestArtifactPage: vi.fn(), artPage: { offset: 0, limit: 20, total: 0 } };

  // 最小依赖：addMsg 在真 DOM 上追加气泡并返回元素
  const addMsg = (_cls: string, html: string) => {
    const d = document.createElement("div");
    d.className = "msg";
    d.innerHTML = html;
    stream.appendChild(d);
    return d;
  };
  const deps = {
    esc: (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string)),
    nowTime: () => "00:00:00",
    addMsg,
    scrollToBottom: () => {},
    document,
    artPage: calls.artPage,
    requestArtifactPage: calls.requestArtifactPage,
  };

  const names = Object.keys(deps);
  const fn = new Function(...names, `${FN_SRC}; return renderArtifactPage;`)(
    ...names.map((n) => (deps as Record<string, unknown>)[n]),
  );
  return { fn, calls, stream };
}

describe("手机端产物分页：真实 DOM 渲染", () => {
  it("21 条产物 / 每页 20 → 出现分页条，第 1 / 2 页，共 21 项", () => {
    const { fn, stream } = build();
    const rows = Array.from({ length: 20 }, (_, i) => ({ name: `a${i}.exe`, kind: "exe", size: 10 }));
    const box = fn({ artifacts: rows, total: 21, offset: 0, limit: 20 }, "meta");

    expect(stream.querySelectorAll(".msg").length).toBe(1);
    const pager = box.querySelector(".pager");
    expect(pager, "产物超过一页时必须出现分页条").toBeTruthy();
    expect(pager!.querySelector(".pager-info")!.textContent).toContain("第 1 / 2 页");
    expect(pager!.querySelector(".pager-info")!.textContent).toContain("共 21 项");
  });

  it("首页「上一页」禁用、「下一页」可点", () => {
    const { fn } = build();
    const rows = Array.from({ length: 20 }, (_, i) => ({ name: `a${i}.exe` }));
    const box = fn({ artifacts: rows, total: 21, offset: 0, limit: 20 }, null);
    const btns = box.querySelectorAll(".pager button");
    expect(btns.length).toBe(2);
    expect((btns[0] as HTMLButtonElement).disabled).toBe(true);   // 上一页
    expect((btns[1] as HTMLButtonElement).disabled).toBe(false);  // 下一页
  });

  it("点「下一页」请求 offset = 20", () => {
    const { fn, calls } = build();
    const rows = Array.from({ length: 20 }, (_, i) => ({ name: `a${i}.exe` }));
    const box = fn({ artifacts: rows, total: 21, offset: 0, limit: 20 }, null);
    (box.querySelectorAll(".pager button")[1] as HTMLButtonElement).click();
    expect(calls.requestArtifactPage).toHaveBeenCalledWith(20);
  });

  it("末页只剩 1 条：「上一页」可点、「下一页」禁用", () => {
    const { fn } = build();
    const box = fn({ artifacts: [{ name: "a20.exe" }], total: 21, offset: 20, limit: 20 }, null);
    const btns = box.querySelectorAll(".pager button");
    expect(btns.length).toBe(2);
    expect((btns[0] as HTMLButtonElement).disabled).toBe(false);
    expect((btns[1] as HTMLButtonElement).disabled).toBe(true);
    expect(box.querySelector(".pager-info")!.textContent).toContain("第 2 / 2 页");
  });

  it("产物不足一页 → 不出现分页条（别给用户一个没用的翻页控件）", () => {
    const { fn } = build();
    const box = fn({ artifacts: [{ name: "a.exe" }, { name: "b.exe" }], total: 2, offset: 0, limit: 20 }, null);
    expect(box.querySelector(".pager")).toBeNull();
  });

  it("空目录 → 显示「（无产物）」，也不出现分页条", () => {
    const { fn } = build();
    const box = fn({ artifacts: [], total: 0, offset: 0, limit: 20 }, null);
    expect(box.textContent).toContain("（无产物）");
    expect(box.querySelector(".pager")).toBeNull();
  });
});
