// @vitest-environment jsdom
// 复制按钮兜底（web_ai_bridge._capture.copyAllBlocks）的单元测试。
// 桥接是 Rust include_str! 注入网页的原生脚本，这里直接在 jsdom 里执行源码。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface CopyApi {
  copyAllBlocks: () => void;
}

let events: Array<Record<string, unknown>> = [];

/** 载入桥接并返回复制兜底入口 */
function loadBridge(): CopyApi {
  events = [];
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args: { event: string; payload?: Record<string, unknown> }) => {
      if (cmd === "plugin:event|emit" && args.payload?.stage) events.push(args.payload);
      return Promise.resolve();
    },
  };
  new Function(BRIDGE_SRC)();
  const api = (window as unknown as Record<string, any>).__WTE_BRIDGE__?._capture;
  if (!api) throw new Error("桥接未暴露 _capture 测试入口");
  return api as CopyApi;
}

/** jsdom 无布局：伪造可见矩形，否则 visible() 会把所有元素判成隐藏 */
function stubSize(el: Element | null, width = 120, height = 48) {
  if (!el) throw new Error("测试 fixture 元素不存在");
  const rect = {
    width,
    height,
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  };
  Object.defineProperty(el, "getClientRects", { value: () => [rect], configurable: true });
  Object.defineProperty(el, "getBoundingClientRect", { value: () => rect, configurable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
});

afterEach(() => {
  (window as unknown as Record<string, any>).__wte_cleanup?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("复制按钮兜底 copyAllBlocks", () => {
  it("点击代码块的复制按钮并按顺序回传 copy-block 事件", async () => {
    document.body.innerHTML =
      '<div id="answer"><pre><code>#include &lt;iostream&gt;\nint main(){ return 0; }</code></pre>' +
      '<button id="copy" aria-label="复制">复制</button></div>';
    stubSize(document.querySelector("#answer"), 500, 300);
    stubSize(document.querySelector("pre"), 400, 200);
    stubSize(document.querySelector("#copy"), 40, 30);
    let clicked = 0;
    document.querySelector("#copy")!.addEventListener("click", () => {
      clicked += 1;
    });

    loadBridge().copyAllBlocks();
    await vi.advanceTimersByTimeAsync(600);

    expect(clicked).toBe(1);
    const blocks = events.filter((e) => e.stage === "copy-block");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].total).toBe(1);
    expect(blocks[0].hasBtn).toBe(true);
    expect(String(blocks[0].code)).toContain("int main()");
  });

  it("页面没有代码块时回传 copy-fallback-failed，不误点其它按钮", () => {
    document.body.innerHTML = '<div id="answer"><p>纯文字回复</p></div>';
    stubSize(document.querySelector("#answer"), 500, 300);
    loadBridge().copyAllBlocks();
    const failed = events.filter((e) => e.stage === "copy-fallback-failed");
    expect(failed).toHaveLength(1);
    expect(events.filter((e) => e.stage === "copy-block")).toHaveLength(0);
  });
});
