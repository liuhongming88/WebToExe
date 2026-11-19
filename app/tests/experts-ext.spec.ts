// 导入专家清单契约：129 位桌面专家必须完整、可 @、可召唤。
// 生成源：scripts/import-desktop-experts.mjs → app/public/experts.ext.json
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface ExtEntry {
  id: string;
  name: string;
  role: string;
  prompt: string;
  skills: string[];
  tags: string[];
  aliases: string[];
}

const doc = JSON.parse(
  readFileSync(resolve(process.cwd(), "public/experts.ext.json"), "utf8"),
) as { count: number; experts: Record<string, ExtEntry> };
const list = Object.values(doc.experts);

describe("experts.ext.json 导入清单", () => {
  it("数量与 key 一致，至少 129 位", () => {
    expect(list.length).toBe(doc.count);
    expect(list.length).toBeGreaterThanOrEqual(129);
  });

  it("id / 名称全局唯一", () => {
    expect(new Set(list.map((e) => e.id)).size).toBe(list.length);
    expect(new Set(list.map((e) => e.name)).size).toBe(list.length);
  });

  it("每条都有可注入的人设与职责，且提示词保持紧凑", () => {
    for (const e of list) {
      expect(e.name.trim(), e.id).not.toBe("");
      expect(e.role.trim(), e.id).not.toBe("");
      expect(e.prompt, e.id).toContain(`你是「${e.name}」`);
      // 首轮网页协议要整条塞进输入框，专家人设不能过长
      expect(e.prompt.length, `${e.name} 人设 ${e.prompt.length} 字`).toBeLessThanOrEqual(600);
    }
  });

  it("所有专家都已归入垂类，且标签可搜索", () => {
    for (const e of list) {
      expect(e.tags.length, e.id).toBeGreaterThan(0);
      expect(e.tags[0], e.id).not.toBe("通用专家");
    }
    const categories = new Set(list.map((e) => e.tags[0]));
    expect(categories.size).toBeGreaterThanOrEqual(15);
  });

  it("别名必须能被 @ 解析器识别（只含中英文/数字/下划线/连字符）", () => {
    for (const e of list) {
      for (const a of e.aliases) {
        expect(a, e.name).toMatch(/^[\w\u4e00-\u9fa5-]+$/);
        expect(a).not.toBe(e.name);
      }
    }
  });
});
