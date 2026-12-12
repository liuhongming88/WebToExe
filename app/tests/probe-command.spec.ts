import { describe, expect, it } from "vitest";
import { parseProbeCommand, probeBinaryName, splitProbeArgs } from "../src/utils/probeCommand";

describe("probeCommand（只读探针：不触 shell，只放行只读命令）", () => {
  it("放行计数类命令：rg --files / rg -c / findstr / git 只读子命令", () => {
    expect(parseProbeCommand("rg --files src").ok).toBe(true);
    expect(parseProbeCommand('rg -c "export function" src').ok).toBe(true);
    expect(parseProbeCommand('findstr /R /N "^" src/main.rs').ok).toBe(true);
    expect(parseProbeCommand("git status --short").ok).toBe(true);
    expect(parseProbeCommand("git ls-files").ok).toBe(true);
    expect(parseProbeCommand("git log --oneline -5").ok).toBe(true);
    expect(parseProbeCommand("npm ls --depth=0").ok).toBe(true);
    expect(parseProbeCommand("npm -v").ok).toBe(true);
  });

  it("解析出可执行文件与 argv（引号内空格不再切分）", () => {
    const r = parseProbeCommand('rg -c "export function" src');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cmd.file).toBe("rg");
    expect(r.cmd.args).toEqual(["-c", "export function", "src"]);
  });

  it("拒绝 shell 元字符：管道 / 重定向 / 串联", () => {
    for (const cmd of ["rg foo | head", "git status > out.txt", "git status && git log", "rg `whoami`"]) {
      const r = parseProbeCommand(cmd);
      expect(r.ok, cmd).toBe(false);
    }
  });

  it("拒绝非白名单可执行文件（含写操作命令）", () => {
    for (const cmd of ["node -e 1", "npm test", "cargo build", "powershell -c dir", "cmd /C dir", "del x"]) {
      expect(parseProbeCommand(cmd).ok, cmd).toBe(false);
    }
  });

  it("拒绝 git 的写操作与环境改写参数", () => {
    expect(parseProbeCommand("git commit -m x").ok).toBe(false);
    expect(parseProbeCommand("git checkout main").ok).toBe(false);
    expect(parseProbeCommand("git -c core.pager=cat log").ok).toBe(false);
    expect(parseProbeCommand("git --output=x.log log").ok).toBe(false);
    expect(parseProbeCommand("git config user.name foo").ok).toBe(false);
    expect(parseProbeCommand("git config --get user.name").ok).toBe(true);
  });

  it("拒绝 rg 的可执行/解压类参数", () => {
    expect(parseProbeCommand("rg --pre ./hook.sh foo").ok).toBe(false);
    expect(parseProbeCommand("rg -z foo").ok).toBe(false);
  });

  it("空命令 / 超长命令 / 引号未闭合一律拒绝", () => {
    expect(parseProbeCommand("   ").ok).toBe(false);
    expect(parseProbeCommand(`rg ${"a".repeat(600)}`).ok).toBe(false);
    expect(parseProbeCommand('rg "unclosed').ok).toBe(false);
  });

  it("utils：二进制名归一 + 切词", () => {
    expect(probeBinaryName("C:\\tools\\rg.exe")).toBe("rg");
    expect(probeBinaryName("GIT.EXE")).toBe("git");
    const s = splitProbeArgs("rg -c 'a b' src");
    expect(s.ok).toBe(true);
    if (s.ok) expect(s.tokens).toEqual(["rg", "-c", "a b", "src"]);
  });
});
