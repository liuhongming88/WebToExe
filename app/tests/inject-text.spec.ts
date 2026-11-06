// @vitest-environment jsdom
// 输入框定位与文本注入的单元测试。
// 背景 Bug：通义千问页面里日志显示「已发送」，但网页输入框实际是空的 →
// 平台白等 45 秒后超时切站。根因是 (1) 可能选中了页面顶部搜索框而非聊天输入框，
// (2) 富文本框重渲染把文本抹掉，(3) 旧的「输入框清空 = 已发送」判定把空输入框误判成发送成功。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface InjectApi {
  findInput: () => Element | null;
  pick: (list: Element[]) => Element | null;
  candidates: () => Element[];
  fill: (el: Element, text: string) => boolean;
  force: (el: Element, text: string) => boolean;
  contains: (got: string, want: string) => boolean;
  valueOf: (el: Element) => string;
  realPaste: (el: Element, text: string) => void;
}

/** 给元素伪造布局：jsdom 不做排版，visible()/pickComposer() 都依赖 rect */
function stubRect(el: Element, top: number, width: number, height: number) {
  const rect = {
    width,
    height,
    x: 0,
    y: top,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    toJSON: () => ({}),
  };
  Object.defineProperty(el, "getClientRects", { value: () => [rect], configurable: true });
  Object.defineProperty(el, "getBoundingClientRect", { value: () => rect, configurable: true });
}

function loadBridge(): InjectApi {
  new Function(BRIDGE_SRC)();
  const api = (window as unknown as Record<string, any>).__WTE_BRIDGE__?._inject;
  if (!api) throw new Error("桥接未暴露 _inject 测试入口");
  return api as InjectApi;
}

/**
 * 千问新版对话页结构：
 * - 顶部：侧栏搜索框（textarea，高度小）
 * - 底部：真正的聊天输入框（textarea + data-placeholder="向千问提问"，高度大）
 */
function setupQianwenPage(): { api: InjectApi; search: HTMLTextAreaElement; composer: HTMLTextAreaElement } {
  document.body.innerHTML = `
    <div class="layout">
      <div class="sidebar"><textarea class="search" placeholder="搜索对话"></textarea></div>
      <div class="chat-main">
        <textarea id="chat-input" data-placeholder="向千问提问"></textarea>
      </div>
    </div>`;
  const search = document.querySelector("textarea.search") as HTMLTextAreaElement;
  const composer = document.querySelector("#chat-input") as HTMLTextAreaElement;
  stubRect(search, 40, 240, 28);
  stubRect(composer, 620, 640, 84);
  return { api: loadBridge(), search, composer };
}

/** 富文本编辑器版本的页面（contenteditable + 顶部搜索框） */
function setupQianwenRichPage(): { api: InjectApi; editor: HTMLElement } {
  document.body.innerHTML = `
    <div class="sidebar"><textarea class="search" placeholder="搜索对话"></textarea></div>
    <div class="chat-main">
      <div id="chat-input" contenteditable="true" data-placeholder="向千问提问"></div>
    </div>`;
  const search = document.querySelector("textarea.search") as HTMLTextAreaElement;
  const editor = document.querySelector("#chat-input") as HTMLElement;
  stubRect(search, 40, 240, 28);
  stubRect(editor, 620, 640, 84);
  // jsdom 不计算 isContentEditable，这里手动标记为可编辑
  Object.defineProperty(editor, "isContentEditable", { value: true, configurable: true });
  return { api: loadBridge(), editor };
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
});

afterEach(() => {
  (window as unknown as Record<string, any>).__wte_cleanup?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("输入框定位：必须选中屏幕下半部分的主输入框", () => {
  it("顶部搜索框与底部聊天框同时存在时，选中底部聊天框", () => {
    const { api, composer } = setupQianwenPage();
    expect(api.findInput()).toBe(composer);
  });

  it("富文本编辑器与搜索框同时存在时，选中底部富文本编辑器", () => {
    const { api, editor } = setupQianwenRichPage();
    expect(api.findInput()).toBe(editor);
  });

  it("零尺寸（隐藏）的输入框会被过滤掉", () => {
    document.body.innerHTML = `
      <textarea class="hidden"></textarea>
      <textarea class="real" data-placeholder="向千问提问"></textarea>`;
    const hidden = document.querySelector("textarea.hidden") as HTMLTextAreaElement;
    const real = document.querySelector("textarea.real") as HTMLTextAreaElement;
    stubRect(hidden, 0, 0, 0);
    stubRect(real, 640, 600, 80);
    const api = loadBridge();
    expect(api.findInput()).toBe(real);
  });
});

describe("文本注入：原生 Setter / innerText + InputEvent 派发", () => {
  it("textarea 注入后 value 包含需求文字，并派发 input 事件（发送按钮才会亮）", () => {
    const { api, composer } = setupQianwenPage();
    const events: InputEvent[] = [];
    composer.addEventListener("input", (e) => events.push(e as InputEvent));

    api.fill(composer, "写一个贪吃蛇游戏");

    expect(composer.value).toContain("写一个贪吃蛇游戏");
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].inputType).toBe("insertText");
    expect(events[0].bubbles).toBe(true);
  });

  it("富文本编辑器注入后 innerText 包含需求文字，并派发 input 事件", () => {
    const { api, editor } = setupQianwenRichPage();
    const events: InputEvent[] = [];
    editor.addEventListener("input", (e) => events.push(e as InputEvent));

    api.fill(editor, "写一个贪吃蛇游戏");

    expect(String((editor as any).innerText)).toContain("写一个贪吃蛇游戏");
    expect(events.length).toBeGreaterThan(0);
  });

  it("框架把文本抹掉后，force() 能重新注入成功", () => {
    const { api, composer } = setupQianwenPage();
    api.fill(composer, "写一个贪吃蛇游戏");
    // 模拟 React 重渲染清空了 DOM 值
    composer.value = "";
    expect(api.force(composer, "写一个贪吃蛇游戏")).toBe(true);
    expect(composer.value).toContain("写一个贪吃蛇游戏");
  });

  it("contains() 忽略富文本插入的多余空白", () => {
    const api = loadBridge();
    expect(api.contains("写一个\n\n贪吃蛇  游戏", "写一个 贪吃蛇 游戏")).toBe(true);
    expect(api.contains("", "写一个贪吃蛇游戏")).toBe(false);
  });
});

describe("系统级真实粘贴兜底：JS 注入被富文本编辑器忽略时改走 OS 级粘贴", () => {
  it("realPaste 发出 web-ai-realpaste 事件，并携带输入框中心坐标", () => {
    const calls: { cmd: string; args: any }[] = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args: any) => {
        calls.push({ cmd, args });
        return Promise.resolve(null);
      },
    };
    const { api, editor } = setupQianwenRichPage();

    api.realPaste(editor, "写一个贪吃蛇游戏");

    const ev = calls.find((c) => c.args?.event === "web-ai-realpaste");
    expect(ev).toBeTruthy();
    expect(ev!.args.payload.text).toBe("写一个贪吃蛇游戏");
    // 输入框 rect 为 left=0/top=620/640×84 → 中心点 (320, 662)
    expect(ev!.args.payload.x).toBe(320);
    expect(ev!.args.payload.y).toBe(662);
  });
});
