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
  sendPrompt: (text: string) => void;
  forceExtract: (reason: string, skipValidate?: boolean) => boolean;
}

let events: Array<Record<string, unknown>> = [];

/** 载入桥接并返回复制兜底入口 */
function loadBridge(): CopyApi {
  events = [];
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args: { event: string; payload?: Record<string, unknown> }) => {
      if (cmd === "plugin:event|emit" && args.payload) {
        events.push({ event: args.event, ...args.payload });
      }
      return Promise.resolve();
    },
  };
  new Function(BRIDGE_SRC)();
  const bridge = (window as unknown as Record<string, any>).__WTE_BRIDGE__;
  if (!bridge?._capture) throw new Error("桥接未暴露 _capture 测试入口");
  return {
    copyAllBlocks: bridge._capture.copyAllBlocks,
    sendPrompt: bridge.sendPrompt,
    forceExtract: bridge.forceExtract,
  } as CopyApi;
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
  window.history.replaceState({}, "", "/");
  document.body.innerHTML = "";
});

afterEach(() => {
  (window as unknown as Record<string, any>).__wte_cleanup?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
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

  it("普通 div 的 shadow root 内代码块也能被复制兜底抓到", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<div><pre><code>#include &lt;iostream&gt;\nint main(){ return 0; }</code></pre></div>';
    stubSize(shadow.querySelector("pre"), 400, 200);

    loadBridge().copyAllBlocks();
    await vi.advanceTimersByTimeAsync(50);

    const blocks = events.filter((e) => e.stage === "copy-block");
    expect(blocks).toHaveLength(1);
    expect(String(blocks[0].code)).toContain("int main()");
    expect(events.filter((e) => e.stage === "copy-fallback-failed")).toHaveLength(0);
  });

  it("回传语言、行数、块数、同源消息和截断状态", async () => {
    document.body.innerHTML =
      '<div id="answer">' +
      '<pre><code>#include &lt;iostream&gt;\nint main(){ return 0; }</code></pre>' +
      '<pre><code>#include &lt;iostream&gt;\nint main() {\n  std::cout &lt;&lt; "x";</code></pre>' +
      '</div>';
    stubSize(document.querySelector("#answer"), 500, 300);
    document.querySelectorAll("pre").forEach((pre) => stubSize(pre, 400, 200));

    loadBridge().copyAllBlocks();
    await vi.advanceTimersByTimeAsync(120);

    const blocks = events.filter((e) => e.stage === "copy-block");
    expect(blocks).toHaveLength(2);
    const first = blocks[0].capture as Record<string, unknown>;
    const second = blocks[1].capture as Record<string, unknown>;
    expect(first.language).toBe("cpp");
    expect(first.lineCount).toBe(2);
    expect(first.blockCount).toBe(2);
    expect(first.truncated).toBe(false);
    expect(second.truncated).toBe(true);
    expect(String(second.completenessIssue)).toContain("大括号未闭合");
    expect(first.sourceMessage).toBe(second.sourceMessage);
    expect(String(first.sessionKey)).toContain(location.origin);
  });

  it("主 web-ai-code 通道同样携带抓取元数据", async () => {
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    stubSize(input, 400, 100);
    const bridge = loadBridge();
    bridge.sendPrompt("写一个 C++ 程序");
    document.body.innerHTML =
      '<div><pre><code>#include &lt;iostream&gt;\nint main(){ return 0; }</code></pre></div>';
    stubSize(document.querySelector("pre"), 400, 200);
    await vi.advanceTimersByTimeAsync(1200);

    // 等待期间可能已被提前抓取；forceExtract 对重复代码返回 false 也属正常。
    bridge.forceExtract("test", true);

    const captured = events.filter((e) => e.event === "web-ai-code");
    expect(captured.length).toBeGreaterThan(0);
    const meta = captured[captured.length - 1].capture as Record<string, unknown>;
    expect(meta.language).toBe("cpp");
    expect(meta.lineCount).toBe(2);
    expect(meta.blockCount).toBe(1);
    expect(meta.truncated).toBe(false);
    expect(String(meta.sourceMessage)).toContain("message-");
  });

  it("提问后切到另一条会话会熔断，不复制新会话代码", () => {
    window.history.replaceState({}, "", "/chat/one");
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    stubSize(input, 400, 100);
    const bridge = loadBridge();
    bridge.sendPrompt("写一个 C++ 程序");
    window.history.pushState({}, "", "/chat/two");

    bridge.copyAllBlocks();
    bridge.copyAllBlocks(); // 已熔断轮次的重复兜底同样必须被拒绝

    const drift = events.filter((e) => e.stage === "session-drift");
    expect(drift).toHaveLength(1);
    expect(drift[0].expectedSession).toContain("/chat/one");
    expect(drift[0].actualSession).toContain("/chat/two");
    expect(events.filter((e) => e.stage === "copy-block")).toHaveLength(0);
  });

  it("新建会话后自动补 conversation id 不算漂移", async () => {
    window.history.replaceState({}, "", "/chat");
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    stubSize(input, 400, 100);
    const bridge = loadBridge();
    bridge.sendPrompt("写一个 C++ 程序");
    document.body.innerHTML =
      '<div><pre><code>#include &lt;iostream&gt;\nint main(){ return 0; }</code></pre></div>';
    stubSize(document.querySelector("pre"), 400, 200);
    window.history.pushState({}, "", "/chat/abc123");

    bridge.copyAllBlocks();
    await vi.advanceTimersByTimeAsync(50);

    expect(events.filter((e) => e.stage === "session-drift")).toHaveLength(0);
    const blocks = events.filter((e) => e.stage === "copy-block");
    expect(blocks).toHaveLength(1);
    expect(String((blocks[0].capture as Record<string, unknown>).sessionKey)).toContain("/chat/abc123");
  });
});
