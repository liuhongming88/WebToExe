// 技能选择器口径：关键词筛选（AND 语义）+ 版本标签（技能包才有版本）
import { describe, expect, it } from "vitest";
import type { SkillMeta } from "../src/api/invoke";
import {
  filterSkills,
  skillVersionLabel,
} from "../src/composables/useSkillPicker";

function meta(partial: Partial<SkillMeta> & { name: string }): SkillMeta {
  return {
    title: partial.name,
    bytes: 100,
    language: "cpp",
    description: "",
    version: "",
    packaged: false,
    role: "",
    workflow: "",
    success_metrics: "",
    ...partial,
  } as SkillMeta;
}

const LIST: SkillMeta[] = [
  meta({ name: "cpp_console", title: "C++ 纯控制台程序（cpp_console）" }),
  meta({ name: "dev-expert-pro", title: "编程专家 Pro", version: "1.1.0", packaged: true, description: "鸿蒙 ArkTS 与工程专题" }),
  meta({ name: "tdd", title: "tdd", version: "0.1.0", packaged: true, description: "测试驱动开发" }),
  meta({ name: "grilling", title: "grilling", description: "需求拷问" }),
];

describe("filterSkills", () => {
  it("空关键词返回全量且保持顺序", () => {
    expect(filterSkills(LIST, "").map((s) => s.name)).toEqual([
      "cpp_console",
      "dev-expert-pro",
      "tdd",
      "grilling",
    ]);
    expect(filterSkills(LIST, "   ").length).toBe(4);
  });

  it("按中文标题命中（用户输入「专家」就能看到卡片）", () => {
    expect(filterSkills(LIST, "专家").map((s) => s.name)).toEqual(["dev-expert-pro"]);
  });

  it("按 id 命中也行（英文名免切输入法）", () => {
    expect(filterSkills(LIST, "dev-expert").map((s) => s.name)).toEqual(["dev-expert-pro"]);
  });

  it("描述也参与匹配（只写在 description 里的「鸿蒙」能搜到）", () => {
    expect(filterSkills(LIST, "鸿蒙").map((s) => s.name)).toEqual(["dev-expert-pro"]);
  });

  it("大小写不敏感", () => {
    expect(filterSkills(LIST, "CPP").map((s) => s.name)).toEqual(["cpp_console"]);
  });

  it("多词是 AND：每个词都要命中", () => {
    expect(filterSkills(LIST, "专家 pro").map((s) => s.name)).toEqual(["dev-expert-pro"]);
    expect(filterSkills(LIST, "专家 tdd")).toEqual([]);
  });

  it("无命中返回空数组，不抛异常", () => {
    expect(filterSkills(LIST, "不存在的技能")).toEqual([]);
  });
});

describe("skillVersionLabel", () => {
  it("技能包有版本 → 带 v 前缀", () => {
    expect(skillVersionLabel(meta({ name: "x", version: "1.1.0", packaged: true }))).toBe("v1.1.0");
  });

  it("技能包没版本 → 空串（不显示 —）", () => {
    expect(skillVersionLabel(meta({ name: "x", version: "", packaged: true }))).toBe("");
  });

  it("内置散装 md（packaged=false）即便有 version 也不显示", () => {
    expect(skillVersionLabel(meta({ name: "x", version: "1.0", packaged: false }))).toBe("");
  });
});
