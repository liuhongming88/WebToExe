import { describe, expect, it } from "vitest";
import { isDesktopConfirmation, resolveDesktopTask } from "../src/stores/devmodePure";

describe("桌面闭环 · 授权/确认短句识别", () => {
  it("纯授权/确认短句 → true", () => {
    for (const t of [
      "现在可以操作桌面软件",
      "现在可以操作软件",
      "可以了",
      "可以开始吧",
      "好的，开始吧",
      "继续",
      "嗯嗯",
      "OK",
      "确认",
      "那你来吧",
    ]) {
      expect(isDesktopConfirmation(t), t).toBe(true);
    }
  });

  it("带具体任务的句子 → false（绝不能被当成纯确认）", () => {
    for (const t of [
      "搜索桌面软件",
      "继续做小龙虾海报",
      "可以打开 CorelDRAW 吗",
      "帮我做一个可以在桌面运行的程序",
      "现在可以操作桌面软件，然后做张海报",
      "用cdr排一个海报",
    ]) {
      expect(isDesktopConfirmation(t), t).toBe(false);
    }
  });
});

describe("桌面闭环 · resolveDesktopTask 补全上一轮任务", () => {
  const history = [
    { role: "user", content: "用cdr做一个海报125cm×80cm，小龙虾图片" },
    { role: "assistant", content: "好的，请确认素材放在桌面。" },
    { role: "user", content: "可以了" },
    { role: "assistant", content: "（本轮无文字摘要）" },
  ];

  it("确认短句 → 拼接最近一条非确认用户需求", () => {
    const out = resolveDesktopTask("现在可以操作桌面软件", history);
    expect(out).toContain("现在可以操作桌面软件");
    expect(out).toContain("用cdr做一个海报125cm×80cm，小龙虾图片");
    // 跳过了历史里的另一条确认「可以了」
    expect(out).not.toContain("可以了");
  });

  it("具体任务 → 原样返回，不改写", () => {
    const t = "用PS做张海报";
    expect(resolveDesktopTask(t, history)).toBe(t);
  });

  it("历史里没有具体任务 → 原样返回（不编造）", () => {
    const out = resolveDesktopTask("继续", [
      { role: "user", content: "继续" },
      { role: "assistant", content: "好的" },
    ]);
    expect(out).toBe("继续");
  });
});
