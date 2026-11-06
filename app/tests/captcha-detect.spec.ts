// @vitest-environment jsdom
// 验证码检测 + 人工接管状态机的单元测试。
// web_ai_bridge.js 是 Rust 通过 include_str! 注入网页的原生脚本（不是模块），
// 这里直接读取源码在 jsdom 里执行，通过桥接暴露的 __WTE_BRIDGE__._captcha 断言。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest 里 import.meta.url 不是 file: 协议，用 cwd（app/）定位桥接源码
const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface CaptchaApi {
  probe: () => boolean;
  detect: () => boolean;
  resume: () => boolean;
  isActive: () => boolean;
  since: () => number;
}

/** 桥接通过 web-ai-status 事件上报的阶段名（按发生顺序） */
let statuses: string[] = [];

/** 把桥接脚本加载进当前 jsdom，返回验证码状态机入口 */
function loadBridge(): CaptchaApi {
  statuses = [];
  // 用假的 Tauri IPC 捕获事件（真实环境里是 plugin:event|emit）
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args: { event: string; payload?: { stage?: string } }) => {
      if (cmd === "plugin:event|emit" && args.payload?.stage) statuses.push(args.payload.stage);
      return Promise.resolve();
    },
  };
  new Function(BRIDGE_SRC)();
  const api = (window as unknown as Record<string, any>).__WTE_BRIDGE__?._captcha;
  if (!api) throw new Error("桥接未暴露 _captcha 测试入口");
  return api as CaptchaApi;
}

/**
 * jsdom 不做真实布局：getClientRects 恒为空、尺寸恒为 0，
 * 会让桥接的 visible() 判定所有元素不可见。按需伪造一个可见矩形。
 */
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

/** 构造页面 DOM，并把指定元素伪造为可见 */
function render(html: string, selector: string, width = 120, height = 48) {
  document.body.innerHTML = html;
  stubSize(document.querySelector(selector), width, height);
}

/** 只取验证码相关阶段，避免 boot / login 等无关事件干扰 */
function captchaStages() {
  return statuses.filter((s) => s.startsWith("captcha-"));
}

beforeEach(() => {
  // 冻结时钟并禁用真实定时器：桥接 boot 里的 3 秒基线 / 500ms 轮询不会干扰用例
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-06T10:00:00+08:00"));
  document.body.innerHTML = "";
});

afterEach(() => {
  (window as unknown as Record<string, any>).__wte_cleanup?.();
  delete (window as unknown as Record<string, unknown>).__WTE_BRIDGE__;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("验证码探测：识别真实验证码", () => {
  it("阿里 nc-container 滑块组件 → 命中", () => {
    render('<div id="nc_1" class="nc-container"></div>', "#nc_1", 300, 60);
    expect(loadBridge().probe()).toBe(true);
  });

  it("极验 iframe（src 含 geetest）→ 命中", () => {
    render('<iframe src="https://static.geetest.com/captcha"></iframe>', "iframe", 300, 60);
    expect(loadBridge().probe()).toBe(true);
  });

  it("高层级遮罩 + 「请完成安全验证」文案 → 命中", () => {
    render(
      '<div id="mask" style="position:absolute;z-index:120">请完成安全验证</div>',
      "#mask",
      300,
      200,
    );
    expect(loadBridge().probe()).toBe(true);
  });
});

describe("验证码探测：避免误判", () => {
  it("普通聊天页面（输入框 + 历史消息）不误判", () => {
    document.body.innerHTML =
      '<div class="chat"><div class="msg">你好</div><textarea placeholder="输入消息"></textarea></div>';
    const cap = loadBridge();
    expect(cap.probe()).toBe(false);
    expect(cap.detect()).toBe(false);
    expect(cap.isActive()).toBe(false);
    expect(captchaStages()).toEqual([]);
  });

  it("普通 slider 控件（非验证码组件）不误判", () => {
    render('<div class="slider" id="volume"><span class="thumb">音量</span></div>', "#volume", 240, 40);
    expect(loadBridge().probe()).toBe(false);
  });

  it("尺寸过小的 captcha 图标不触发接管", () => {
    render('<div class="captcha-icon"></div>', ".captcha-icon", 20, 20);
    expect(loadBridge().probe()).toBe(false);
  });
});

describe("人工接管状态机", () => {
  it("检测到验证码 → 暂停并只提示一次", () => {
    render('<div id="nc_2" class="nc-container"></div>', "#nc_2", 300, 60);
    const cap = loadBridge();
    expect(cap.detect()).toBe(true);
    expect(cap.isActive()).toBe(true);
    expect(captchaStages()).toEqual(["captcha-detected"]);
    // 仍处于接管中：重复检测不会重复刷提示
    expect(cap.detect()).toBe(true);
    expect(captchaStages()).toEqual(["captcha-detected"]);
  });

  it("点「我已完成」后恢复自动流程", () => {
    render('<div id="nc_3" class="nc-container"></div>', "#nc_3", 300, 60);
    const cap = loadBridge();
    cap.detect();
    expect(cap.resume()).toBe(true);
    expect(cap.isActive()).toBe(false);
    expect(captchaStages()).toEqual(["captcha-detected", "captcha-resolved"]);
  });

  it("验证码 DOM 仍在时 resume 不会误放行（会重新接管）", () => {
    render('<div id="nc_4" class="nc-container"></div>', "#nc_4", 300, 60);
    const cap = loadBridge();
    cap.detect();
    cap.resume();
    expect(cap.detect()).toBe(true);
    expect(cap.isActive()).toBe(true);
    expect(captchaStages()).toEqual([
      "captcha-detected",
      "captcha-resolved",
      "captcha-detected",
    ]);
  });

  it("验证码已消失时 resume 后不再接管", () => {
    render('<div id="nc_5" class="nc-container"></div>', "#nc_5", 300, 60);
    const cap = loadBridge();
    cap.detect();
    document.body.innerHTML = ""; // 用户完成验证，弹窗消失
    cap.resume();
    expect(cap.detect()).toBe(false);
    expect(cap.isActive()).toBe(false);
  });

  it("未进入接管时 resume 为空操作", () => {
    const cap = loadBridge();
    expect(cap.resume()).toBe(false);
    expect(captchaStages()).toEqual([]);
  });

  it("等待超过 5 分钟自动超时，解除接管并继续流程", () => {
    render('<div id="nc_6" class="nc-container"></div>', "#nc_6", 300, 60);
    const cap = loadBridge();
    expect(cap.detect()).toBe(true);
    vi.setSystemTime(new Date("2026-11-06T10:05:01+08:00")); // 超时 1 秒
    expect(cap.detect()).toBe(false);
    expect(cap.isActive()).toBe(false);
    expect(captchaStages()).toEqual(["captcha-detected", "captcha-timeout"]);
  });
});
