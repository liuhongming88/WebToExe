// 语义重排纯函数：prompt 构造与结果解析（不依赖 DOM / 不调 LLM，确定性可单测）。
import { describe, expect, it } from "vitest";
import { buildRerankPrompt, parseRerankIndices, rerankByLLM } from "../src/utils/semanticRerank";

describe("语义重排 · prompt 构造", () => {
  it("候选带编号与中文标签，任务描述进 prompt", () => {
    const { system, user } = buildRerankPrompt("做一个贪吃蛇小游戏", [
      { id: "a", kind: "issue", text: "写小游戏失败：贪吃蛇碰撞" },
      { id: "b", kind: "fix", text: "蛇身碰撞 → 用数组存蛇身坐标" },
    ]);
    expect(user).toContain("做一个贪吃蛇小游戏");
    expect(user).toContain("[0] 失败：写小游戏失败");
    expect(user).toContain("[1] 修复：蛇身碰撞");
    expect(system).toContain("语义相关性");
  });
});

describe("语义重排 · 结果解析", () => {
  it("标准 JSON 数组", () => {
    expect(parseRerankIndices("[0, 2]", 3)).toEqual([0, 2]);
  });

  it("宽容：模型夹带解释文字也能抓出编号", () => {
    expect(parseRerankIndices("相关的是第 1 条和第 2 条", 3)).toEqual([1, 2]);
  });

  it("越界 / 负数 / 重复自动过滤", () => {
    expect(parseRerankIndices("[0, 3, -1, 0]", 3)).toEqual([0]);
  });

  it("空 / 非数字 / 空数组返回空数组", () => {
    expect(parseRerankIndices("[]", 3)).toEqual([]);
    expect(parseRerankIndices("没有相关的", 3)).toEqual([]);
    expect(parseRerankIndices("", 3)).toEqual([]);
    expect(parseRerankIndices("null", 3)).toEqual([]);
  });
});

describe("语义重排 · rerankByLLM 编排", () => {
  const cands = [
    { id: "a", kind: "issue", text: "x" },
    { id: "b", kind: "fix", text: "y" },
    { id: "c", kind: "note", text: "z" },
  ];

  it("LLM 返回 ok 时解析出编号", async () => {
    const chat = async () => ({ ok: true, content: "[0, 2]" });
    expect(await rerankByLLM("任务", cands, chat)).toEqual([0, 2]);
  });

  it("LLM 不可用（ok:false）返回 null", async () => {
    const chat = async () => ({ ok: false, content: "" });
    expect(await rerankByLLM("任务", cands, chat)).toBeNull();
  });

  it("LLM 抛异常返回 null（不阻断）", async () => {
    const chat = async () => {
      throw new Error("boom");
    };
    expect(await rerankByLLM("任务", cands, chat)).toBeNull();
  });

  it("空候选直接返回空数组，不调 LLM", async () => {
    let called = false;
    const chat = async () => {
      called = true;
      return { ok: true, content: "[]" };
    };
    expect(await rerankByLLM("任务", [], chat)).toEqual([]);
    expect(called).toBe(false);
  });
});
