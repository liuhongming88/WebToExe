// 系统终端重定位 + 底部色带收缩 契约测试。
// 用户口径：
// ① 系统终端挪到对话框上方、默认隐藏，左栏按钮 / Ctrl+` 打开；
// ② 终端头部提供「⚡ 命令」预置命令下拉（记不住命令，点一下执行）；
// ③ 左右栏隐藏后对话框下面的「色块」收短：左右两端各缩 10px。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const LAYOUT = "../src/components/layout/MainLayout.vue";
const DEVTERMINAL = "../src/components/dev/DevTerminal.vue";
const TERMINAL = "../src/components/code/TerminalPanel.vue";

describe("🖥️ 系统终端重定位 + 对话框色带收缩", () => {
  it("DevTerminal 在对话框上方承载系统终端（不再由 MainLayout 底部渲染）", () => {
    const term = read(DEVTERMINAL);
    // 终端插在 composer-wrap 之前（对话框上方）
    expect(term.indexOf("<TerminalPanel")).toBeGreaterThan(-1);
    expect(term.indexOf("<TerminalPanel")).toBeLessThan(term.indexOf('class="composer-wrap"'));
    // 默认隐藏：跟随 showTerminal 开关
    expect(term).toMatch(/<TerminalPanel v-if="layout\.showTerminal" \/>/);
    // 导入 TerminalPanel
    expect(term).toContain('import TerminalPanel from "../code/TerminalPanel.vue"');
  });

  it("MainLayout 只在非开发者模式渲染系统终端（dev 模式交给 DevTerminal）", () => {
    const src = read(LAYOUT);
    expect(src).toMatch(
      /<TerminalPanel v-if="layout\.showTerminal && !kid\.enabled && !dev\.enabled" \/>/,
    );
  });

  it("showTerminal 默认关闭（用户要求默认隐藏）", () => {
    const layout = read("../src/stores/layout.ts");
    expect(layout).toContain("showTerminal: readBool(LS_TERMINAL, false)");
  });

  it("终端头部提供「⚡ 命令」预置命令下拉（点一下写入 shell 并执行）", () => {
    const src = read(TERMINAL);
    // ⚡ 命令按钮 + 下拉容器
    expect(src).toContain('class="cmd-anchor"');
    expect(src).toContain("commandsOpen = !commandsOpen");
    expect(src).toContain('class="cmd-pop"');
    expect(src).toContain("v-for=\"c in COMMON_CMDS\"");
    // 预置清单包含常用命令
    expect(src).toContain('label: "dir"');
    expect(src).toContain('label: "node -v"');
    expect(src).toContain('label: "git status"');
    // 执行：写入标准输入 + 回车
    expect(src).toContain("api.terminalWrite(sessionId, cmd + \"\\r\")");
    // 下拉向上展开（锚在按钮上，bottom 向上）
    expect(src).toMatch(/\.cmd-pop \{[\s\S]*?bottom: calc\(100% \+ 6px\)/);
  });

  it("对话框底部色带左右各缩 10px（不再顶到中栏两缘）", () => {
    const term = read(DEVTERMINAL);
    // margin 0 10px + width 收窄到 calc(100% - 20px)，box-sizing 下恰好填满、无溢出
    expect(term).toMatch(/\.composer-wrap \{[\s\S]*?margin: 0 10px;/);
    expect(term).toMatch(/\.composer-wrap \{[\s\S]*?width: calc\(100% - 20px\);/);
    expect(term).toMatch(/\.composer-wrap \{[\s\S]*?max-width: calc\(100% - 20px\);/);
  });
});
