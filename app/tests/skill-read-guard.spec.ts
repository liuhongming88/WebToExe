// read_skill 安全闸单测：白名单 + 路径穿越防护
import { describe, expect, it } from "vitest";
import { checkSkillRead } from "../src/utils/skillReadGuard";

const INSTALLED = ["dev-expert-pro", "uizze-ui", "ext__grilling"];

describe("checkSkillRead 白名单", () => {
  it("已安装技能放行，且回填真实 id（ext__ 前缀也认）", () => {
    expect(checkSkillRead({ name: "uizze-ui" }, INSTALLED)).toEqual({
      ok: true,
      name: "uizze-ui",
      path: "",
    });
    expect(checkSkillRead({ name: "grilling" }, INSTALLED)).toEqual({
      ok: true,
      name: "ext__grilling",
      path: "",
    });
    expect(checkSkillRead({ name: "ext__grilling" }, INSTALLED)).toEqual({
      ok: true,
      name: "ext__grilling",
      path: "",
    });
  });

  it("未安装技能拒绝", () => {
    const r = checkSkillRead({ name: "totally-middleware" }, INSTALLED);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.code).toBe("SKILL_NOT_INSTALLED");
  });

  it("空名字 / 非法名字拒绝", () => {
    expect(checkSkillRead({ name: "" }, INSTALLED)).toMatchObject({ ok: false, code: "SKILL_NAME_EMPTY" });
    expect(checkSkillRead({ name: "../../etc" }, INSTALLED)).toMatchObject({ ok: false, code: "SKILL_NAME_INVALID" });
    expect(checkSkillRead({ name: "a\\b" }, INSTALLED)).toMatchObject({ ok: false, code: "SKILL_NAME_INVALID" });
  });
});

describe("checkSkillRead 路径穿越防护", () => {
  const bad = [
    "../../../etc/passwd",
    "..\\..\\windows\\system32",
    "C:\\Users\\Administrator\\id_rsa",
    "/etc/passwd",
    "~/secrets.txt",
    "\\\\server\\share\\x",
    "references/../../..",
    "references/workflow.md\u0000",
  ];
  it("一律拒绝越界路径", () => {
    for (const p of bad) {
      const r = checkSkillRead({ name: "uizze-ui", path: p }, INSTALLED);
      expect(r.ok, `应拒绝：${p}`).toBe(false);
      expect(!r.ok && r.code).toBe("SKILL_PATH_INVALID");
    }
  });

  it("合法包内相对路径放行", () => {
    for (const p of ["references/workflow.md", "scripts/run.py", "SKILL.md", "references/harmonyos/arkui/index.md"]) {
      expect(checkSkillRead({ name: "dev-expert-pro", path: p }, INSTALLED)).toEqual({
        ok: true,
        name: "dev-expert-pro",
        path: p,
      });
    }
  });

  it("反斜杠会被归一化成 /", () => {
    expect(checkSkillRead({ name: "uizze-ui", path: "references\\workflow.md" }, INSTALLED)).toEqual({
      ok: true,
      name: "uizze-ui",
      path: "references/workflow.md",
    });
  });
});
