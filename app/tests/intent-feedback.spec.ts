// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildIntentFeedbackContext,
  clearIntentFeedback,
  intentFeedbackSimilarity,
  loadIntentFeedback,
  pruneIntentFeedback,
  recordIntentFeedback,
  retrieveIntentFeedback,
} from "../src/utils/intentFeedback";

const SCOPES = ["", "E:/proj/A", "E:/proj/B"];

beforeEach(() => {
  for (const s of SCOPES) clearIntentFeedback(s);
});

describe("intentFeedback / 记录与去重", () => {
  it("只有原话、没有纠正结论不落库", () => {
    expect(recordIntentFeedback({ text: "做个网页" })).toBeNull();
    expect(loadIntentFeedback("")).toEqual([]);
  });

  it("记录原话 + 正确答案，并去重同结论", () => {
    recordIntentFeedback({ text: "做个打地鼠", wrong: "cpp", right: "html", note: "澄清卡改选" });
    recordIntentFeedback({ text: "做个打地鼠", wrong: "cpp", right: "html", note: "重复" });
    const list = loadIntentFeedback("");
    expect(list).toHaveLength(1);
    expect(list[0].right).toBe("html");
  });
});

describe("intentFeedback / 样本治理", () => {
  it("过期样本（超过 TTL）被淘汰，新样本保留", () => {
    localStorage.setItem(
      "webtoexe.intent.feedback.v1",
      JSON.stringify([
        { text: "很久以前的误判", right: "cpp", ts: 1 },
        { text: "新近的误判", right: "html", ts: Date.now() },
      ]),
    );
    expect(pruneIntentFeedback()).toBe(1);
    const list = loadIntentFeedback("");
    expect(list).toHaveLength(1);
    expect(list[0].text).toBe("新近的误判");
  });

  it("无过期样本时清理返回 0，不丢数据", () => {
    recordIntentFeedback({ text: "写个计算器", right: "cpp" });
    expect(pruneIntentFeedback()).toBe(0);
    expect(loadIntentFeedback("")).toHaveLength(1);
  });
});

describe("intentFeedback / 相似度检索", () => {
  it("相似度对同主题更高", () => {
    const near = intentFeedbackSimilarity("写个贪吃蛇小游戏", "用C++写个贪吃蛇");
    const far = intentFeedbackSimilarity("写个贪吃蛇小游戏", "做个数据可视化大屏");
    expect(near).toBeGreaterThan(far);
  });

  it("检索优先返回同类纠正样本", () => {
    recordIntentFeedback({ text: "写个贪吃蛇", right: "html" });
    recordIntentFeedback({ text: "做个数据大屏", right: "html" });
    const hit = retrieveIntentFeedback("写个贪吃蛇小游戏", { limit: 1 });
    expect(hit).toHaveLength(1);
    expect(hit[0].right).toBe("html");
    expect(hit[0].text).toContain("贪吃蛇");
  });
});

describe("intentFeedback / 项目隔离与注入", () => {
  it("不同项目互不可见", () => {
    recordIntentFeedback({ text: "写个计算器", right: "cpp", scope: "E:/proj/A" });
    expect(loadIntentFeedback("E:/proj/B")).toEqual([]);
    expect(loadIntentFeedback("E:/proj/A")).toHaveLength(1);
  });

  it("生成 few-shot 片段，包含正确理解", () => {
    recordIntentFeedback({ text: "写个打地鼠", wrong: "cpp 控制台", right: "html 网页", scope: "E:/proj/A" });
    const ctx = buildIntentFeedbackContext("写个打地鼠小游戏", { scope: "E:/proj/A" });
    expect(ctx).toContain("历史纠错样本");
    expect(ctx).toContain("html 网页");
    expect(ctx).toContain("曾误判");
  });

  it("无命中时返回空串，不占 token", () => {
    expect(buildIntentFeedbackContext("写个区块链浏览器", { scope: "E:/proj/A" })).toBe("");
  });

  it("清空后不再返回", () => {
    recordIntentFeedback({ text: "写个计算器", right: "cpp", scope: "E:/proj/A" });
    clearIntentFeedback("E:/proj/A");
    expect(loadIntentFeedback("E:/proj/A")).toEqual([]);
  });
});
