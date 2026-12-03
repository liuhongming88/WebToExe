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
    expect(SRC).toContain("if (!preview.activePath && activeModelPath) switchToPreview();");
  });

  it("AI 预览态保存回退到保存并编译，按钮不会看起来失灵", () => {
    expect(SRC).toMatch(/if \(!path\) \{[\s\S]{0,400}saveAndBuild\(\)/);
  });
});
