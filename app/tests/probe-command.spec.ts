import { describe, expect, it } from "vitest";
import { parseProbeCommand, probeBinaryName, splitProbeArgs } from "../src/utils/probeCommand";

describe("probeCommand（只读探针：仅 .exe、无垫片、不走 shell）", () => {
  it("放行计数类命令：rg --files / rg -c / findstr / git 只读子命令", () => {
    expect(parseProbeCommand("rg --files src").ok).toBe(true);
    expect(parseProbeCommand('rg -c "export function" src').ok).toBe(true);
    // rg pattern 里的 `|` 交替在引号内允许（exe argv 直传安全）
    expect(parseProbeCommand('rg -c "foo|bar" src').ok).toBe(true);
    expect(parseProbeCommand('findstr /R /N "^" src/main.rs').ok).toBe(true);
    expect(parseProbeCommand("git status --short").ok).toBe(true);
    expect(parseProbeCommand("git ls-files").ok).toBe(true);
    expect(parseProbeCommand("git log --oneline -5").ok).toBe(true);
  });

  it("解析出可执行文件与 argv（引号内空格/元字符不再切分）", () => {
    const r = parseProbeCommand('rg -c "a|b" src');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cmd.file).toBe("rg");
    expect(r.cmd.args).toEqual(["-c", "a|b", "src"]);
  });

  it("拒绝垫片命令（npm/npx 等解析到 .cmd → 后端走 cmd.exe /C，参数可注入）", () => {
    for (const cmd of ["npm -v", "npm ls --depth=0", "npx foo", "powershell -c dir", "cmd /C dir"]) {
      const r = parseProbeCommand(cmd);
      expect(r.ok, cmd).toBe(false);
      if (!r.ok) expect(r.reason).toContain("垫片");
    }
    // 注入链复现：npm 引号内 `|` 曾被 NPM_LS_FLAG 放行 —— 现在 npm 直接被拒
    expect(parseProbeCommand('npm ls "--depth=0|calc"').ok).toBe(false);
    expect(parseProbeCommand("npm ls --depth=0&whoami").ok).toBe(false);
  });

  it("拒绝脚本/垫片扩展名", () => {
    for (const cmd of ["rg.cmd --files", "C:\\tools\\rg.bat --files", "dir.ps1"]) {
      expect(parseProbeCommand(cmd).ok, cmd).toBe(false);
    }
  });

  it("拒绝非白名单可执行文件（含写操作命令）", () => {
    for (const cmd of ["node -e 1", "cargo build", "del x", "tar -xf x"]) {
      expect(parseProbeCommand(cmd).ok, cmd).toBe(false);
    }
  });

  it("引号外的管道/重定向/串联一律拒绝（rg foo | head / > out）", () => {
    for (const cmd of ["rg foo | head", "git status > out.txt", "git status && git log", "rg `whoami`"]) {
      const r = parseProbeCommand(cmd);
      expect(r.ok, cmd).toBe(false);
    }
  });

  it("拒绝 git 的写操作、环境改写、可拉起外部程序的子命令/参数", () => {
    expect(parseProbeCommand("git commit -m x").ok).toBe(false);
    expect(parseProbeCommand("git checkout main").ok).toBe(false);
    expect(parseProbeCommand("git -c core.pager=cat log").ok).toBe(false);
    expect(parseProbeCommand("git --output=x.log log").ok).toBe(false);
    expect(parseProbeCommand("git config --get user.name").ok).toBe(false); // config 整体禁用（可写）
    expect(parseProbeCommand("git grep --open-files-in-pager=where.exe foo").ok).toBe(false); // grep 禁用（P1-5）
  });

  it("拒绝 rg 的可执行/解压类参数", () => {
    expect(parseProbeCommand("rg --pre ./hook.sh foo").ok).toBe(false);
    expect(parseProbeCommand("rg -z foo").ok).toBe(false);
  });

  it("空命令 / 超长命令 / 引号未闭合 / 换行一律拒绝", () => {
    expect(parseProbeCommand("   ").ok).toBe(false);
    expect(parseProbeCommand(`rg ${"a".repeat(600)}`).ok).toBe(false);
    expect(parseProbeCommand('rg "unclosed').ok).toBe(false);
    expect(parseProbeCommand("rg a\nwhoami").ok).toBe(false);
  });

  it("utils：二进制名归一 + 切词", () => {
    expect(probeBinaryName("C:\\tools\\rg.exe")).toBe("rg");
    expect(probeBinaryName("GIT.EXE")).toBe("git");
    const s = splitProbeArgs("rg -c 'a b' src");
    expect(s.ok).toBe(true);
    if (s.ok) expect(s.tokens).toEqual(["rg", "-c", "a b", "src"]);
  });

  it("P2-9 `$(` 命令替换与反引号在任何位置都被整串预检拦截", () => {
    // 原实现逐字符 test，`$(` 是双字符模式永远测不到——现在整串预检必须命中
    expect(splitProbeArgs("rg `$(whoami)` src").ok).toBe(false);
    expect(splitProbeArgs("rg foo `id`").ok).toBe(false);
    expect(splitProbeArgs("rg a$()b").ok).toBe(false);
    // 合法命令不受影响
    const ok = splitProbeArgs("rg -c 'a|b' src/main.cpp");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.tokens).toEqual(["rg", "-c", "a|b", "src/main.cpp"]);
  });
});
