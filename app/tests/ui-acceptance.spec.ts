import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  pickClickTargets,
  signatureOf,
  type UiNodeLike,
} from "../src/stores/uiAcceptance";

function node(partial: Partial<UiNodeLike> & { name: string }): UiNodeLike {
  return {
    reference: "@s1:e1",
    role: "Button",
    enabled: true,
    actions: ["Invoke"],
    ...partial,
  };
}

describe("UI 验收 · 点击目标选择", () => {
  it("只选主流程控件，跳过退出/购买/重置等危险按钮", () => {
    const targets = pickClickTargets([
      node({ name: "开始游戏" }),
      node({ name: "退出游戏" }),
      node({ name: "购买道具" }),
      node({ name: "重置分数" }),
      node({ name: "重新开始" }),
    ]);
    expect(targets.map((t) => t.name)).toEqual(["开始游戏", "重新开始"]);
  });

  it("跳过禁用、不可点击与重名控件，最多两个", () => {
    const targets = pickClickTargets([
      node({ name: "开始", enabled: false }),
      node({ name: "继续", role: "Text", actions: [] }),
      node({ name: "新游戏" }),
      node({ name: "新游戏" }),
      node({ name: "Play", role: "MenuItem" }),
      node({ name: "重玩" }),
    ]);
    expect(targets.map((t) => t.name)).toEqual(["新游戏", "Play"]);
  });

  it("界面指纹能识别节点新增或改名", () => {
    const before = signatureOf([node({ name: "开始" }), node({ name: "分数 0" })]);
    const same = signatureOf([node({ name: "分数 0" }), node({ name: "开始" })]);
    const changed = signatureOf([node({ name: "开始" }), node({ name: "分数 10" })]);
    const added = signatureOf([
      node({ name: "开始" }),
      node({ name: "分数 0" }),
      node({ name: "胜利" }),
    ]);
    expect(same).toBe(before);
    expect(changed).not.toBe(before);
    expect(added).not.toBe(before);
  });

  it("HTML 走本地浏览器探针（真实 DOM 点击）并清理 Webview", () => {
    const src = readFileSync(resolve(process.cwd(), "src/stores/uiAcceptance.ts"), "utf8");
    expect(src).toContain('listen<Record<string, unknown>>("probe-ui-result"');
    expect(src).toContain("api.spawnUiProbe(");
    expect(src).toContain("api.closeUiProbe()");
    // 探针能力文件必须存在，否则子 Webview 无权回传事件
    const cap = readFileSync(
      resolve(process.cwd(), "src-tauri/capabilities/ui-probe.json"),
      "utf8",
    );
    expect(cap).toContain("wte-ui-probe");
    expect(cap).toContain("core:event:default");
  });
});
