// 全局设置按钮点击链路：路由守卫里 await detach() 若 IPC 永不 settle，
// 导航会被无限挂起，表现为「点了没反应」。必须有超时上限兜底。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(resolve(__dirname, "../src/router.ts"), "utf8");

describe("全局设置按钮 · 路由守卫", () => {
  it("离开工作台的 detach 有超时上限，不会被 IPC 挂起卡死", () => {
    expect(SRC).toMatch(/Promise\.race\(\[\s*webchat\.detach\(\)/);
    expect(SRC).toMatch(/setTimeout\(resolve,\s*1500\)/);
  });

  it("设置路由已注册，且守卫不阻断导航", () => {
    expect(SRC).toContain('path: "/settings"');
    expect(SRC).toMatch(/router\.beforeEach[\s\S]*return true;/);
  });
});
