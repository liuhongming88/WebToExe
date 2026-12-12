// 意图路由回归集：给「意图路由收敛」兜底，锁住三类易错的边界。
//
// 为什么单独一个文件：decideIntent 的意图判定是全链路第一道门，历史上有过
// 「用户要 PPT / 要改现有网页，却一路建了个 C++ 控制台」这类静默错路由。
// 这里只断言**稳定的路由契约**（纯本地正则 + 上下文锚定，不依赖模型）：
//   A. 网页 ↔ 桌面 绝不串（高置信）；
//   B. PPT / 演示 / 幻灯片 不许悄悄落到 C++ 控制台（保持低置信待澄清）；
//   C. 「改现有代码」靠上下文锚定到正确语言，而不是默认回 C++；
//   D. 强信号入口的确定性路由（H5 → web、大屏 → dashboard、Python → python）。
// 改动 decideIntent 时必须先跑本文件：任何一条变红都说明路由契约被破坏。
import { describe, expect, it, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  clearIntentCache,
  decideIntent,
  type IntentCtx,
  type IntentDecision,
  classifyExecutionMode,
  isPureChatTurn,
} from "../src/stores/requirement";

const noCtx = (over: Partial<IntentCtx> = {}): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  ...over,
});

const HIGH = 70;

function route(prompt: string, ctx: Partial<IntentCtx> = {}): IntentDecision {
  return decideIntent(prompt, noCtx(ctx));
}

function isCppConsole(d: IntentDecision): boolean {
  return d.language === "cpp" && d.ui_type === "console";
}

function isWeb(d: IntentDecision): boolean {
  return d.language === "html" && (d.ui_type === "web" || d.ui_type === "dashboard");
}

beforeEach(() => {
  setActivePinia(createPinia());
  clearIntentCache();
});

describe("A. 网页 ↔ 桌面 绝不串（高置信）", () => {
  it("强网页信号的请求，绝不落到 C++ 控制台", () => {
    for (const p of [
      "帮我做一个公司官网网页",
      "写一个 H5 活动页",
      "做一个响应式网站首页",
      "做一个数据可视化大屏",
      "做个贪吃蛇小游戏",
    ]) {
      const d = route(p);
      expect(isWeb(d), `${p} 应路由到 web/dashboard，实际 lang=${d.language} ui=${d.ui_type}`).toBe(true);
      expect(d.confidence).toBeGreaterThanOrEqual(HIGH);
      expect(isCppConsole(d), `${p} 绝不能落到 C++ 控制台`).toBe(false);
    }
  });

  it("强桌面信号的请求，绝不落到网页", () => {
    for (const p of [
      "帮我写一个桌面窗口程序",
      "做一个 Windows 桌面 GUI 应用",
      "写一个命令行工具",
    ]) {
      const d = route(p);
      expect(d.language === "html", `${p} 不应路由到 HTML，实际 lang=${d.language}`).toBe(false);
    }
  });
});

describe("B. PPT / 演示 / 幻灯片 不许悄悄落到 C++ 控制台", () => {
  it("PPT 类请求必须是低置信（待澄清），而不是高置信 C++ 控制台", () => {
    for (const p of [
      "帮我做一个汇报PPT，讲季度销售",
      "做一个产品发布演示幻灯片",
      "做个汇报演示文稿",
      "做一个 PPT",
      "做个产品发布演示",
    ]) {
      const d = route(p);
      // 拿不准就保持低置信走澄清，不能自作主张高置信写一个 C++ 程序
      expect(d.confidence, `${p} 置信应低于 ${HIGH}（应待澄清，实际 ${d.language}/${d.ui_type} conf=${d.confidence}）`).toBeLessThan(HIGH);
      expect(isCppConsole(d) && d.confidence >= HIGH, `${p} 绝不能高置信落到 C++ 控制台`).toBe(false);
    }
  });
});

describe("C. 「改现有代码」靠上下文锚定，不默认回 C++", () => {
  it("上下文是网页时，改页面 → html/web", () => {
    for (const ctx of [
      { contextLang: "html" },
      { memoryLang: "html" },
      { contextLang: "html", previewLang: "html" },
    ]) {
      const d = route("把现有页面加一个按钮", ctx);
      expect(isWeb(d), `ctx=${JSON.stringify(ctx)} 应路由 web，实际 ${d.language}/${d.ui_type}`).toBe(true);
    }
  });

  it("上下文是 C++ 时，加函数 → cpp（不误判成网页）", () => {
    const d = route("在现有 C++ 程序里加一个函数", { contextLang: "cpp" });
    expect(d.language).toBe("cpp");
    expect(d.confidence).toBeGreaterThanOrEqual(HIGH);
  });

  it("上下文是网页时，改游戏 → html/web", () => {
    const d = route("给我现有贪吃蛇加个暂停键", { memoryLang: "html" });
    expect(isWeb(d)).toBe(true);
    expect(d.confidence).toBeGreaterThanOrEqual(HIGH);
  });
});

describe("D. 强信号入口的确定性路由（锁定防漂移）", () => {
  it("H5 / 官网网页 → html web", () => {
    expect(isWeb(route("写一个 H5 活动页"))).toBe(true);
    expect(isWeb(route("帮我做一个公司官网网页"))).toBe(true);
  });

  it("数据可视化大屏 → html dashboard", () => {
    const d = route("做一个数据可视化大屏");
    expect(d.language).toBe("html");
    expect(d.ui_type).toBe("dashboard");
  });

  it("Python 脚本 → python（不抢成 cpp）", () => {
    const d = route("写一个 Python 脚本处理 CSV");
    expect(d.language).toBe("python");
    expect(d.confidence).toBeGreaterThanOrEqual(HIGH);
  });

  it("贪吃蛇小游戏 → html web（网页游戏不强制编译 exe）", () => {
    const d = route("做个贪吃蛇小游戏");
    expect(d.language).toBe("html");
    expect(d.ui_type).toBe("web");
    expect(d.confidence).toBeGreaterThanOrEqual(HIGH);
  });
});

describe("E. 副脑路由探针闸门（对话秒回）：desktop 请求永不误判为纯闲聊", () => {
  // 12-12 真机「你好」也要隔 5 秒才回：orchestrator.dispatch 的 routeIntent 探针
  // 串行打一次副脑 LLM（3s 超时），纯闲聊也白等。修法是按 agent.maybeRouteDesktop
  // 同款闸门 `if (!isPureChatTurn(body))` 跳过。安全前提是下面这条不变式：
  //   任何 desktop 操作请求 must NOT be isPureChatTurn —— 否则闸门会跳过探针漏掉桌面闭环。
  it("desktop 操作请求永远不是纯闲聊（探针不会被跳过）", () => {
    for (const p of [
      "让她搜索桌面软件",
      "打开 Excel",
      "用 CorelDRAW 搞张传单",
      "打开控制面板",
      "帮我卸载这个程序",
    ]) {
      expect(isPureChatTurn(p), `${p} 被误判为纯闲聊，desktop 探针会被跳过`).toBe(false);
    }
  });

  it("纯闲聊永远不是 desktop 执行模式（跳过探针后不会误入桌面闭环）", () => {
    for (const p of ["你好", "你是谁", "你能进化吗", "今天天气不错"]) {
      expect(classifyExecutionMode(p, null), `${p} 不应被 regex 判成 desktop`).not.toBe("desktop");
    }
  });

  it("desktop 请求在无副脑（探针超时→null）时 regex 仍能兜底判出 desktop", () => {
    for (const p of ["让她搜索桌面软件", "打开 Excel", "用 CorelDRAW 搞张传单"]) {
      expect(classifyExecutionMode(p, null), `${p} regex 兜底应判 desktop`).toBe("desktop");
    }
  });
});
