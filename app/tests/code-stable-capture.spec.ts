// @vitest-environment jsdom
// 代码块「稳定即完成」看门狗（真机 12-06 10:0x）：
// 回复容器里混着计时器/光标等噪声时，watchText 一直小幅变化，
// 3 秒静默与 15 秒无增长兜底永远不触发，平台就永远停在「代码生成中」。
// 这里验证：只要本轮新增代码块 3 秒没变，即使页面文本还在变，也会立刻抓码回传。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

let events: Array<Record<string, unknown>> = [];

function loadBridge(): { sendPrompt: (t: string) => void } {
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
  return (window as unknown as Record<string, { sendPrompt: (t: string) => void }>).__WTE_BRIDGE__;
}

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
  (window as unknown as Record<string, { __wte_cleanup?: () => void }>).__wte_cleanup?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("代码块稳定看门狗", () => {
  it("页面文本持续变化（计时器噪声）时，代码块静止 3 秒也会立刻抓码", async () => {
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    stubSize(input, 400, 100);
    const bridge = loadBridge();
    bridge.sendPrompt("写一个 C++ 程序");

    // 代码块很短（不满足提前抓取的最小规模），只靠「静默」才能抓；
    // 但同一回复容器里有个每 400ms 变一次的计时器文本 → 静默永远不会到点。
    document.body.innerHTML =
      '<div id="answer"><pre><code>int main(){ return 0; }</code></pre>' +
      '<p id="noise">思考中 0s</p></div>';
    stubSize(document.querySelector("#answer"), 600, 400);
    stubSize(document.querySelector("pre"), 400, 120);
    stubSize(document.querySelector("#noise"), 200, 24);

    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      const noise = document.querySelector("#noise");
      if (noise) noise.textContent = "思考中 " + n + "s";
    }, 400);

    await vi.advanceTimersByTimeAsync(4500);
    clearInterval(timer);

    const captured = events.filter((e) => e.event === "web-ai-code");
    expect(captured.length).toBeGreaterThan(0);
    expect(String(captured[captured.length - 1].code)).toContain("int main()");
    // 必须是「代码块稳定」这条路径兜住的，而不是静默（静默被噪声一直重置）
    const stable = events.filter((e) => e.stage === "code-stable");
    expect(stable.length).toBeGreaterThan(0);
  });
});
