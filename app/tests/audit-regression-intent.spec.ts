// 全量审计回归：意图理解 + 领域识别 + 编译链路 的真实缺陷修复。
// 每条对应一次可复现的误判/失败，防止回归。
import { describe, expect, it } from "vitest";
import { detectUnsupportedLanguage, classifyUserIntent, isPureChatTurn } from "../src/stores/requirement";
import { detectDomain } from "../src/utils/domainProfile";
import { classifyIntent } from "../src/utils/intentClassifier";
import { createRunState, reviseGoal } from "../src/utils/goalSpec";

describe("审计回归 · Go 语言宽词边界", () => {
  it("写个 Go 微服务后端 / 做个 Go 程序 命中 Go", () => {
    expect(detectUnsupportedLanguage("写个 Go 微服务后端")).toBe("Go");
    expect(detectUnsupportedLanguage("做个 Go 程序")).toBe("Go");
    expect(detectUnsupportedLanguage("用 Go 写一个爬虫")).toBe("Go");
  });
  it("英文 go（let's go / go 看看）不误伤", () => {
    expect(detectUnsupportedLanguage("let's go 看看这个网页")).toBeNull();
    expect(detectUnsupportedLanguage("go to the next page")).toBeNull();
  });
});

describe("审计回归 · 编译疑问句不被 BUILD 抢占", () => {
  it("编译环境怎么配置 / 编译报错 不判 build", () => {
    expect(classifyIntent("编译环境怎么配置").action).not.toBe("build");
    expect(classifyIntent("为什么编译失败").action).not.toBe("build");
    expect(classifyIntent("编译报错怎么解决").action).not.toBe("build");
  });
  it("真实编译指令仍判 build", () => {
    expect(classifyIntent("帮我重新编译一下当前项目").action).toBe("build");
    expect(classifyIntent("编译这个项目").action).toBe("build");
  });
});

describe("审计回归 · 「脚本」不再误判 video 域", () => {
  it("Python / shell 脚本 → code 域", () => {
    expect(detectDomain("用 Python 写个脚本，把目录里的图片批量改名")).toBe("code");
    expect(detectDomain("写个 shell 脚本自动化备份")).toBe("code");
  });
  it("强视频词仍判 video", () => {
    expect(detectDomain("做个短视频口播")).toBe("video");
    expect(detectDomain("剪辑一个抖音作品")).toBe("video");
  });
});

describe("审计回归 · ANALYZE 只读分析放行 unsupported 语言", () => {
  it("分析一个 Rust 项目不被 unsupported 闸门拒绝", () => {
    expect(classifyUserIntent("分析这个 Rust 项目")).toBe("ANALYZE");
    expect(detectUnsupportedLanguage("分析这个 Rust 项目")).toBe("Rust");
    // ANALYZE 不是执行意图 → 即便 isPureChatTurn=false，闸门也不拦（与 orchestrator 修复对齐）
    expect(isPureChatTurn("分析这个 Rust 项目")).toBe(false);
  });
});

describe("审计回归 · 目标变更刷新 domainTag", () => {
  it("code 需求改写成 novel，domainTag 更新", () => {
    const s = createRunState("用 C++ 写个计算器并编译", "code", "测试");
    const { state } = reviseGoal(s, "写一部网文，共三章", "用户改需求");
    expect(state.domainTag).toBe("novel");
  });
  it("未变域保持", () => {
    const s = createRunState("用 C++ 写个计算器并编译", "code", "测试");
    const { state } = reviseGoal(s, "把计算器界面加个暗黑模式", "细化");
    expect(state.domainTag).toBe("code");
  });
});
