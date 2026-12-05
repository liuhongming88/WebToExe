// @vitest-environment jsdom
// 网页输入框接管回归契约（V8.5）：
//   1. 默认不接管：网页内发送 → 只回传 user-prompt（旧被动模式）；
//   2. setTakeOver(true)：回车/点击发送被拦下 → 回传 user-submit，且默认行为被阻止；
//   3. 回车 + 点击 1.5s 内同文本只回传一次（防双发）；
//   4. 过短内容（确认/数字）无论是否接管都必须放行，绝不吞用户输入；
//   5. setTakeOver(false) 立即恢复旧行为。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface BridgeApi {
  setTakeOver: (flag: boolean) => boolean;
  getTakeOver: () => boolean;
  releaseSubmitHold: () => boolean;
  sendPromptWithFile: (
    instruction: string,
    fileName: string,
    content: string,
    fallbackParts?: string[],
  ) => boolean;
  _inject: { findInput: () => Element | null };
}

/** jsdom 不做排版：给输入框/按钮伪造可见矩形，桥接才会认作主输入框 */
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

let invoke: ReturnType<typeof vi.fn>;

function setup(): {
  bridge: BridgeApi;
  composer: HTMLTextAreaElement;
  send: HTMLButtonElement;
} {
  document.body.innerHTML = `
    <div class="chat-main">
      <textarea id="chat-input" data-placeholder="向千问提问"></textarea>
      <button id="send">发送</button>
    </div>`;
  const composer = document.querySelector("#chat-input") as HTMLTextAreaElement;
  const send = document.querySelector("#send") as HTMLButtonElement;
  stubRect(composer, 620, 640, 84);
  stubRect(send, 700, 80, 36);
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });

  new Function(BRIDGE_SRC)();
  const bridge = (window as unknown as Record<string, unknown>).__WTE_BRIDGE__ as BridgeApi;
  if (!bridge) throw new Error("桥接未暴露 __WTE_BRIDGE__");
  return { bridge, composer, send };
}

/** 取某类事件的所有 emit 调用参数 */
function emitted(event: string): Array<Record<string, unknown>> {
  return invoke.mock.calls
    .filter(([cmd, args]) => cmd === "plugin:event|emit" && args && args.event === event)
    .map(([, args]) => args.payload as Record<string, unknown>);
}

/** 所有 web-ai-status 的提示文案（发送链路会连续发多条，不能只看最后一条） */
function statusMessages(): string[] {
  return invoke.mock.calls
    .filter(([cmd, args]) => cmd === "plugin:event|emit" && args?.event === "web-ai-status")
    .map(([, args]) => String((args.payload as Record<string, unknown>).message || ""));
}

function pressEnter(el: Element): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
  });
  el.dispatchEvent(ev);
  return ev;
}

function click(el: Element): MouseEvent {
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  vi.useFakeTimers();
  invoke = vi.fn(() => Promise.resolve());
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  document.body.innerHTML = "";
});

afterEach(() => {
  (window as unknown as Record<string, unknown> & { __wte_cleanup?: () => void }).__wte_cleanup
    ?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("网页输入框接管", () => {
  it("默认不接管：回车只回传 user-prompt，且不阻止网页发送", () => {
    const { bridge, composer } = setup();
    expect(bridge.getTakeOver()).toBe(false);

    composer.value = "写一个数据大屏";
    const ev = pressEnter(composer);

    expect(ev.defaultPrevented).toBe(false);
    expect(emitted("web-ai-user-prompt")).toHaveLength(1);
    expect(emitted("web-ai-user-submit")).toHaveLength(0);
  });

  it("开启接管：回车被拦下，回传原文并阻止网页自己的发送", () => {
    const { bridge, composer } = setup();
    expect(bridge.setTakeOver(true)).toBe(true);

    composer.value = "写一个数据大屏";
    const ev = pressEnter(composer);

    expect(ev.defaultPrevented).toBe(true);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);
    expect(emitted("web-ai-user-submit")[0].text).toBe("写一个数据大屏");
    expect(emitted("web-ai-user-prompt")).toHaveLength(0);
    // 状态回执：让平台日志能显示「已拦下，正在注入协议」
    const held = invoke.mock.calls
      .filter(([cmd, args]) => cmd === "plugin:event|emit" && args?.event === "web-ai-status")
      .map(([, args]) => args.payload as Record<string, unknown>)
      .filter((p) => p.stage === "user-submit-held");
    expect(held.length).toBeGreaterThan(0);
  });

  it("回车 + 点击发送在 1.5s 内同文本只回传一次（防双发）", () => {
    const { bridge, composer, send } = setup();
    bridge.setTakeOver(true);

    composer.value = "写一个数据大屏";
    pressEnter(composer);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);
    click(send);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);

    // 平台处理结束后（解锁）再次发送，才会重新回传
    vi.advanceTimersByTime(2000);
    bridge.releaseSubmitHold();
    click(send);
    expect(emitted("web-ai-user-submit")).toHaveLength(2);
  });

  it("平台处理中重复回车只提示、不重复派发（防止并行双任务）", () => {
    const { bridge, composer } = setup();
    bridge.setTakeOver(true);

    composer.value = "写一个数据大屏";
    pressEnter(composer);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);

    // 用户等不及，8 秒后再按一次：必须继续拦下，且不再回传第二条
    vi.advanceTimersByTime(8000);
    const again = pressEnter(composer);
    expect(again.defaultPrevented).toBe(true);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);
    const waiting = invoke.mock.calls
      .filter(([cmd, args]) => cmd === "plugin:event|emit" && args?.event === "web-ai-status")
      .map(([, args]) => args.payload as Record<string, unknown>)
      .filter((p) => p.stage === "user-submit-waiting");
    expect(waiting.length).toBeGreaterThan(0);

    // 平台处理结束解锁后，下一次提交才允许回传
    bridge.releaseSubmitHold();
    vi.advanceTimersByTime(2000);
    pressEnter(composer);
    expect(emitted("web-ai-user-submit")).toHaveLength(2);
  });

  it("前端不回解锁时，看门狗 12s 后自动放行，发送不永久卡死（真机 12-05）", () => {
    const { bridge, composer } = setup();
    bridge.setTakeOver(true);

    composer.value = "写一个数据大屏";
    pressEnter(composer);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);

    // 模拟前端接管链断裂：从不调用 releaseSubmitHold。
    // 8 秒仍在锁内（防双发契约保持），12 秒看门狗到点必须自动放行。
    vi.advanceTimersByTime(8000);
    pressEnter(composer);
    expect(emitted("web-ai-user-submit")).toHaveLength(1);

    vi.advanceTimersByTime(4500);
    const timeout = invoke.mock.calls
      .filter(([cmd, args]) => cmd === "plugin:event|emit" && args?.event === "web-ai-status")
      .map(([, args]) => args.payload as Record<string, unknown>)
      .filter((p) => p.stage === "submit-hold-timeout");
    expect(timeout.length).toBeGreaterThan(0);

    // 放行后再次发送必须能回传（原来会一直被静默吞掉、零日志）
    composer.value = "换个需求再试一次";
    const ev = pressEnter(composer);
    expect(ev.defaultPrevented).toBe(true);
    expect(emitted("web-ai-user-submit")).toHaveLength(2);
  });

  it("超时自动放行后，正常解锁路径仍能幂等重复调用", () => {
    const { bridge, composer } = setup();
    bridge.setTakeOver(true);
    composer.value = "写一个数据大屏";
    pressEnter(composer);
    vi.advanceTimersByTime(13000); // 看门狗已触发
    expect(() => bridge.releaseSubmitHold()).not.toThrow(); // 前端迟到回调不报错
    expect(bridge.releaseSubmitHold()).toBe(true);
  });

  it("过短内容无论是否接管都放行，绝不吞用户输入", () => {
    const { bridge, composer } = setup();
    bridge.setTakeOver(true);

    composer.value = "1";
    const ev = pressEnter(composer);

    expect(ev.defaultPrevented).toBe(false);
    expect(emitted("web-ai-user-submit")).toHaveLength(0);
    expect(emitted("web-ai-user-prompt")).toHaveLength(0);
  });

  it("长文本兜底：<=8000 字单条发送，只有超长才分段", () => {
    const { bridge } = setup();

    // 1800 字在站点单条上限内：必须整条发送，不允许拆段
    bridge.sendPromptWithFile("读附件", "prompt.txt", "x".repeat(1800), undefined);
    let msgs = statusMessages();
    expect(msgs.some((m) => m.includes("改为单条发送"))).toBe(true);
    expect(msgs.some((m) => m.includes("改为分段发送"))).toBe(false);

    bridge.sendPromptWithFile("读附件", "prompt.txt", "x".repeat(9000), undefined);
    msgs = statusMessages();
    expect(msgs.some((m) => m.includes("改为分段发送"))).toBe(true);
  });

  it("关闭接管后立即恢复被动模式", () => {
    const { bridge, composer, send } = setup();
    bridge.setTakeOver(true);
    bridge.setTakeOver(false);
    expect(bridge.getTakeOver()).toBe(false);

    composer.value = "写一个数据大屏";
    click(send);

    // 点击链路上还有桥接自己的其它守卫（回正/验证码），不断言 defaultPrevented，
    // 只看行为：回到被动模式 = 只发 user-prompt，不发 user-submit。
    expect(emitted("web-ai-user-prompt")).toHaveLength(1);
    expect(emitted("web-ai-user-submit")).toHaveLength(0);
  });
});
