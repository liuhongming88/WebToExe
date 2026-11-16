/**
 * requirement · 本地文件路径硬规则专项测试
 * 刘总实测修复：带本地 HTML/C++/Python 文件路径的输入 → 强制 BUILD，绝对禁止 CHAT。
 * 不做任何 mock，直接测真实函数。
 */
import { describe, expect, it } from "vitest";
import { classifyUserIntent, isChatOnlyIntent, LOCAL_SOURCE_FILE_RE } from "../src/stores/requirement";
import { extractLocalHtmlPath } from "../src/stores/devmode";

describe("requirement · 本地文件路径硬规则", () => {
  it("带本地 HTML 绝对路径 + 编译指令 → 强制 BUILD（核心修复场景）", () => {
    const input = "文件：D:\\WebToExe 工业级多智能体工作台\\docs\\dashboard.html\n请帮我编译成exe";
    expect(classifyUserIntent(input)).toBe("BUILD");
    expect(isChatOnlyIntent(input)).toBe(false);
  });

  it("只带本地 HTML 绝对路径（无额外指令）→ 强制 BUILD", () => {
    const input = "D:\\project\\src\\index.html";
    expect(classifyUserIntent(input)).toBe("BUILD");
    expect(isChatOnlyIntent(input)).toBe(false);
  });

  it("带 C++ 文件绝对路径 + 重新编译 → 强制 BUILD", () => {
    const input = "把 C:\\Users\\dev\\hello\\main.cpp 重新编译一下";
    expect(classifyUserIntent(input)).toBe("BUILD");
    expect(isChatOnlyIntent(input)).toBe(false);
  });

  it("带 Python 文件路径 → 强制 BUILD", () => {
    const input = "帮我打包 E:/workspace/main.py 成exe";
    expect(classifyUserIntent(input)).toBe("BUILD");
    expect(isChatOnlyIntent(input)).toBe(false);
  });

  it("路径含中文 + 空格 → 仍能命中正则", () => {
    const input = "D:\\我的项目\\数据大屏\\dashboard.html";
    expect(LOCAL_SOURCE_FILE_RE.test(input)).toBe(true);
    expect(classifyUserIntent(input)).toBe("BUILD");
  });

  it("粘贴长段技术文本末尾带路径 → 不是纯聊天", () => {
    const input = "工具分级是当前智能体架构的核心议题。".repeat(6) + "我还有个文件在 C:\\work\\main.cpp 要打包";
    expect(isChatOnlyIntent(input)).toBe(false);
    expect(classifyUserIntent(input)).toBe("BUILD");
  });

  it("纯寒暄不带路径（长段）→ 是 CHAT 且 isChatOnlyIntent=true", () => {
    // 长段纯寒暄（超过100字），无执行信号、无路径 → 纯聊天
    const input = "你好呀，今天天气怎么样？最近我在学习编程，感觉前端挺有意思的，就是JavaScript的异步回调有时候挺烧脑的，你之前有没有遇到过类似的问题呀？对了，我还想聊聊关于工作生活平衡的话题，现在加班这么多感觉身体都不太好了，周末有什么好的放松方式推荐吗？";
    // 先确保没有触发强代码信号
    expect(input.length).toBeGreaterThan(100);
    expect(classifyUserIntent(input)).toBe("CHAT");
    expect(isChatOnlyIntent(input)).toBe(true);
  });

  it("短寒暄不带路径（<100字）→ classifyUserIntent=CHAT，但 isChatOnlyIntent=false（短指令不拦）", () => {
    const input = "你好，你能做什么";
    expect(classifyUserIntent(input)).toBe("CHAT");
    // isChatOnlyIntent 对短输入一律返回 false（短指令交给后续流水线处理）
    expect(isChatOnlyIntent(input)).toBe(false);
  });

  it("绝对路径正则能匹配真实场景（刘总输入）", () => {
    const input = "文件：D:\\WebToExe 工业级多智能体工作台\\docs\\dashboard.html";
    expect(LOCAL_SOURCE_FILE_RE.test(input)).toBe(true);
  });
});

describe("devmode · 直读本地 HTML 快速通道", () => {
  it("从真实需求里提取 HTML 绝对路径（含中文与空格）", () => {
    const input = "帮我编译成exe\n\n【本次操作目标】\n- 文件：D:\\WebToExe 工业级多智能体工作台\\docs\\dashboard.html";
    expect(extractLocalHtmlPath(input)).toBe(
      "D:\\WebToExe 工业级多智能体工作台\\docs\\dashboard.html",
    );
  });

  it("相对路径 / 无路径 → 返回 null（不误触发快速通道）", () => {
    expect(extractLocalHtmlPath("帮我编译一下 src/index.html")).toBeNull();
    expect(extractLocalHtmlPath("帮我编译成exe")).toBeNull();
  });

  it("只认 .html/.htm，C++ 路径不触发 HTML 快速通道", () => {
    expect(extractLocalHtmlPath("D:\\work\\main.cpp")).toBeNull();
    expect(extractLocalHtmlPath("D:/work/page.htm")).toBe("D:/work/page.htm");
  });
});
