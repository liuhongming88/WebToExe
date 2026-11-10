// 毕业双关验证：第一关 C++ 纯净编译（意图锁定）/ 第二关意图纠错（UI 防呆）
import { describe, expect, it } from "vitest";
import { decideIntent, type IntentCtx } from "../src/stores/requirement";

const empty = (over: Partial<IntentCtx> = {}): IntentCtx => ({
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  ...over,
});

describe("第一关：C++ 纯净编译 — 意图锁定", () => {
  it("「用 C++ 写个控制台 Hello World」→ 强制锁定 cpp（右侧显示 语言: C++）", () => {
    // 默认技能 cpp_console（contextLang=cpp）锁定
    const locked = decideIntent("用 C++ 写个控制台 Hello World", empty({ contextLang: "cpp" }));
    expect(locked.language).toBe("cpp");
    expect(locked.source).toBe("context");
    // 无任何上下文（纯文本显式 C++ 硬锁）也能判 cpp
    const explicit = decideIntent("用 C++ 写个控制台 Hello World", empty());
    expect(explicit.language).toBe("cpp");
    expect(explicit.ui_type).toBe("console");
  });

  it("副脑误判 h5 也不能覆盖显式「用 C++」——绝不把 C++ 识别成 H5", () => {
    const d = decideIntent("用 C++ 写个控制台 Hello World", empty({
      brain: { ok: true, source: "brain", intent_type: "code", language: "html", ui_type: "web" },
    }));
    expect(d.language).toBe("cpp"); // 显式 C++ 硬锁优先
    expect(d.source).toBe("local");
  });
});

describe("第二关：意图纠错 — UI 防呆", () => {
  it("模糊句「帮我写个代码」无上下文时 → 本地兜底 cpp（模棱两可词）", () => {
    const d = decideIntent("帮我写个代码", empty());
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("local");
  });

  it("模糊句 + 历史 C++ 主导（记忆唤醒）→ 推断 cpp", () => {
    const d = decideIntent("帮我写个代码", empty({ memoryLang: "cpp" }));
    expect(d.language).toBe("cpp");
    expect(d.source).toBe("memory");
  });

  it("模糊句被副脑判成 h5 时，用户下拉改 C++ 的手动纠正路径存在（recompileWithLanguage → cpp）", () => {
    // 副脑可能误判 html（这正是防呆要拦的）
    const brainSaysHtml = decideIntent("帮我写个代码", empty({
      brain: { ok: true, source: "brain", intent_type: "code", language: "html", ui_type: "web" },
    }));
    expect(brainSaysHtml.language).toBe("html");
    // 用户手动下拉改 C++：applyLanguage + 重编译目标语言 = cpp（agent.recompileWithLanguage 走这里）
    const corrected = decideIntent("帮我写个代码", empty({ contextLang: "cpp" }));
    expect(corrected.language).toBe("cpp");
  });
});
