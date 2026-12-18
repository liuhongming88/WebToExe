// 右栏代码预览与中栏生成代码的同步契约：
//   1) AI 整份写入（activePath 清空）时必须切回预览模型，不能被旧文件标签的串台守卫吞掉；
//   2) AI 预览态点「保存」不能直接拒绝，要回退到「保存并编译」。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(
  resolve(__dirname, "../src/components/code/CodePreview.vue"),
  "utf8",
);

describe("CodePreview · 中栏代码同步与保存", () => {
  it("AI 整份写入时切回预览模型，不被旧文件标签守卫拦掉", () => {
    expect(SRC).toMatch(/!preview\.activePath && activeModelPath[\s\S]{0,60}switchToPreview\(\)/);
  });

  it("AI 预览态保存回退到保存并编译，按钮不会看起来失灵", () => {
    expect(SRC).toMatch(/if \(!path\) \{[\s\S]{0,400}saveAndBuild\(\)/);
  });

  it("提供一键复制当前代码，并有成功/失败可见反馈", () => {
    expect(SRC).toContain("async function copyCode()");
    expect(SRC).toMatch(/已复制当前代码/);
    expect(SRC).toMatch(/复制失败：当前环境不允许访问剪贴板/);
    expect(SRC).toContain('@click="copyCode"');
  });

  it("无项目目录时历史/图标按钮给出可见提示，不只写右侧日志", () => {
    const toastOnNoRoot = SRC.match(/if \(!project\.root\) \{[\s\S]{0,220}?toast\.push\(/g) || [];
    expect(toastOnNoRoot.length).toBeGreaterThanOrEqual(2);
  });
});
