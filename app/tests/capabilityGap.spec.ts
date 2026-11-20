import { describe, expect, it } from "vitest";
import { detectCapabilityGap, gapLogLine, gapNudge } from "../src/utils/capabilityGap";

describe("detectCapabilityGap", () => {
  it("Windows 中文报错：普通命令缺失", () => {
    const g = detectCapabilityGap("'codegraph' 不是内部或外部命令，也不是可运行的程序或批处理文件。");
    expect(g.kind).toBe("missing_command");
    expect(g.entity).toBe("codegraph");
    expect(g.directive).toContain("auto_install_exe");
    expect(g.directive).toContain("scavenge_skill");
  });

  it("工具链缺失要指向 install_env 的 toolchain", () => {
    const g = detectCapabilityGap("'gcc' 不是内部或外部命令，也不是可运行的程序");
    expect(g.kind).toBe("missing_toolchain");
    expect(g.target).toBe("toolchain:mingw");
    expect(g.directive).toContain('install_env({ target: "toolchain:mingw" })');
  });

  it("node/npx 归到 node 工具链", () => {
    expect(detectCapabilityGap("'npx' 不是内部或外部命令").target).toBe("toolchain:node");
    expect(detectCapabilityGap("bash: npm: command not found").kind).toBe("missing_toolchain");
  });

  it("POSIX command not found：取到真正的命令名", () => {
    const g = detectCapabilityGap("bash: ffmpeg: command not found");
    expect(g.kind).toBe("missing_command");
    expect(g.entity).toBe("ffmpeg");
    expect(g.keyword).toBe("ffmpeg");
  });

  it("Python 模块缺失", () => {
    const g = detectCapabilityGap("ModuleNotFoundError: No module named 'pyinstaller'");
    expect(g.kind).toBe("missing_python_module");
    expect(g.entity).toBe("pyinstaller");
    expect(g.target).toBe("lib:pyinstaller");
    expect(g.directive).toContain("check_env");
  });

  it("Python 子模块取顶层包名", () => {
    expect(detectCapabilityGap("No module named 'pdfplumber.pdf'").entity).toBe("pdfplumber");
  });

  it("Node 模块缺失走 dsh 市场", () => {
    const g = detectCapabilityGap("Error: Cannot find module 'playwright'");
    expect(g.kind).toBe("missing_node_module");
    expect(g.directive).toContain("dsh_market_search");
  });

  it("npm 404 判成包名写错，不要反复重试", () => {
    const g = detectCapabilityGap("npm ERR! 404 '@x/y' is not in this registry.");
    expect(g.kind).toBe("registry_not_found");
    expect(g.directive).toContain("包名或版本写错");
  });

  it("中文泛化「找不到程序」也能识别", () => {
    const g = detectCapabilityGap("找不到程序「trae」，请确认安装路径");
    expect(g.kind).toBe("missing_command");
    expect(g.entity).toBe("trae");
  });

  it("普通编译错误不得误判为缺工具", () => {
    expect(detectCapabilityGap("undefined reference to `WinMain'").kind).toBe("none");
    expect(detectCapabilityGap("error: expected ';' before '}' token").kind).toBe("none");
    expect(detectCapabilityGap("").kind).toBe("none");
  });
});

describe("gapNudge / gapLogLine", () => {
  it("nudge 带补位完成的续跑约束", () => {
    const n = gapNudge(detectCapabilityGap("'gcc' 不是内部或外部命令"));
    expect(n).toContain("能力缺口自动补位");
    expect(n).toContain("立即重试刚才失败的那一步");
    expect(n).toContain("禁止");
  });

  it("none 不产生 nudge 与日志，避免噪声", () => {
    expect(gapNudge(detectCapabilityGap("expected ';'"))).toBe("");
    expect(gapLogLine(detectCapabilityGap("expected ';'"))).toBe("");
  });

  it("专业模式（allowInstall:false）不得把模型导向未挂载的插件/技能工具", () => {
    const n = gapNudge(detectCapabilityGap("'gcc' 不是内部或外部命令"), { allowInstall: false });
    expect(n).toContain("专业模式");
    expect(n).not.toContain("scavenge_skill");
    expect(n).not.toContain("dsh_market_search");
    expect(n).toContain("check_env");
  });

  it("日志行说明缺口类型与实体", () => {
    expect(gapLogLine(detectCapabilityGap("ModuleNotFoundError: No module named 'pyinstaller'"))).toContain(
      "pyinstaller",
    );
  });
});
