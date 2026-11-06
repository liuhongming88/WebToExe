// @vitest-environment jsdom
// 「AI 是否正在生成」识别的单元测试。
// 背景 Bug：豆包/千问的输入框工具栏常年显示「深度思考」「联网搜索」开关，
// 旧逻辑把其中的「思考」当成生成中状态，导致发送校验永远等不到结束（30 秒后误判发送失败）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface ThinkingApi {
  detect: () => boolean;
  generating: () => boolean;
}

/** jsdom 不做布局：把命中的元素全部伪造成可见 */
function stubAll(selector: string, width = 120, height = 32) {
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
  document.querySelectorAll(selector).forEach((el) => {
    Object.defineProperty(el, "getClientRects", { value: () => [rect], configurable: true });
    Object.defineProperty(el, "getBoundingClientRect", { value: () => rect, configurable: true });
  });
}

function loadBridge(): ThinkingApi {
  new Function(BRIDGE_SRC)();
  const api = (window as unknown as Record<string, any>).__WTE_BRIDGE__?._thinking;
  if (!api) throw new Error("桥接未暴露 _thinking 测试入口");
  return api as ThinkingApi;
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

describe("生成状态识别：不把工具栏开关误判为生成中", () => {
  it("豆包「深度思考」开关按钮 → 不视为生成中", () => {
    document.body.innerHTML =
      '<div class="composer"><button type="button"><span>深度思考</span></button></div>';
    stubAll("button, span, div");
    expect(loadBridge().detect()).toBe(false);
  });

  it("「联网搜索」开关 → 不视为生成中", () => {
    document.body.innerHTML = '<div class="toolbar"><div class="toggle">联网搜索</div></div>';
    stubAll("div");
    expect(loadBridge().detect()).toBe(false);
  });

  it("普通按钮里的「思考中」文字 → 不视为生成中", () => {
    document.body.innerHTML = '<button type="button"><span>思考中</span></button>';
    stubAll("button, span");
    expect(loadBridge().detect()).toBe(false);
  });
});

describe("生成状态识别：真实生成信号", () => {
  it("回复区出现「正在生成」→ 视为生成中", () => {
    document.body.innerHTML = '<div class="answer"><span>正在生成</span></div>';
    stubAll("span, div");
    expect(loadBridge().detect()).toBe(true);
  });

  it("回复区出现「正在思考」→ 视为生成中", () => {
    document.body.innerHTML = '<div class="answer"><span>正在思考</span></div>';
    stubAll("span, div");
    expect(loadBridge().detect()).toBe(true);
  });

  it("存在「停止生成」按钮 → 视为正在生成（isGenerating）", () => {
    document.body.innerHTML = '<button aria-label="停止生成">停止生成</button>';
    stubAll("button");
    expect(loadBridge().generating()).toBe(true);
  });

  it("空白页面 → 既不是生成中也不是思考中", () => {
    const cap = loadBridge();
    expect(cap.detect()).toBe(false);
    expect(cap.generating()).toBe(false);
  });
});
