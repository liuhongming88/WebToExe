// 🛡 单轮模型请求守门员：真机 L6 测试时「点停止也停不下来、busy 永久 true」的回归锁。
// 协作式取消只在轮次边界生效，某一轮 chat() 挂死就永远到不了边界；这里保证：
// 停止命中 / 超时 / 正常返回，三条路径都必须让这一轮有明确结局。
import { describe, expect, it } from "vitest";
import { guardChatTurn } from "../src/stores/toolLoop";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("🛡 guardChatTurn", () => {
  it("正常返回：原样透传，不额外延迟", async () => {
    const v = await guardChatTurn(Promise.resolve({ content: "ok" }), { pollMs: 10 });
    expect(v.content).toBe("ok");
  });

  it("用户点停止：挂住的请求立刻被打断，绝不等到它自己返回", async () => {
    let stopped = false;
    const hang = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 5000));
    const p = guardChatTurn(hang, { shouldStop: () => stopped, pollMs: 10, label: "模型通道" });
    setTimeout(() => { stopped = true; }, 20);
    await expect(p).rejects.toThrow(/已被用户停止/);
  });

  it("通道不吐字：超时后中断本轮，错误里带秒数（不会再让 busy 永久占住）", async () => {
    const hang = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 5000));
    await expect(
      guardChatTurn(hang, { timeoutMs: 60, pollMs: 10, label: "模型通道" }),
    ).rejects.toThrow(/无响应，本轮中断/);
  });

  it("源 promise 自己失败：错误原样冒出来，不被守门员吞掉", async () => {
    await expect(guardChatTurn(Promise.reject(new Error("boom")), { pollMs: 10 })).rejects.toThrow("boom");
  });
});
