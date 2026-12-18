// @vitest-environment jsdom
// 失败归因 → 换做法 → 策略战绩：纯函数判定 + 落盘往返。
import { describe, expect, it } from "vitest";
import {
  classifyFailure,
  formatStrategyLine,
  noteStrategy,
  planRetry,
  readStrategyStats,
  saveStrategyStats,
} from "../src/utils/failureTriage";

describe("classifyFailure · 归因", () => {
  it("网络/超时类优先判为 timeout（不被「格式」等词抢走）", () => {
    expect(classifyFailure("请求超时（timeout）")).toBe("timeout");
    expect(classifyFailure("网关 502，连接失败")).toBe("timeout");
    expect(classifyFailure("ECONNRESET / 免费池 429")).toBe("timeout");
  });

  it("模型不按格式给码 → model", () => {
    expect(classifyFailure("连续 3 次未能从网页提取到代码（未找到代码块）")).toBe("model");
    expect(classifyFailure("回答被截断，无法解析 JSON")).toBe("model");
  });

  it("参数问题 → param；环境缺失 → env", () => {
    expect(classifyFailure("工具参数缺失：dir 不合法")).toBe("param");
    expect(classifyFailure("EINVAL: invalid argument")).toBe("param");
    expect(classifyFailure("未安装 g++，找不到编译器")).toBe("env");
    expect(classifyFailure("ENOENT: no such file")).toBe("env");
  });

  it("空文本 / 认不出的错误 → unknown（不硬套归因）", () => {
    expect(classifyFailure("")).toBe("unknown");
    expect(classifyFailure("   ")).toBe("unknown");
    expect(classifyFailure("发生了某种奇怪的问题")).toBe("unknown");
  });
});

describe("planRetry · 换做法", () => {
  it("超时：第一次原样重试，第二次换做法，第三次停手", () => {
    expect(planRetry("timeout", 1)).toMatchObject({ action: "retry" });
    expect(planRetry("timeout", 2)).toMatchObject({ action: "switch" });
    expect(planRetry("timeout", 3)).toMatchObject({ action: "stop" });
    expect(planRetry("timeout", 2).advice).toContain("换网页通道");
  });

  it("模型/参数问题第一次就换做法（原样重试只会重踩）", () => {
    expect(planRetry("model", 1).action).toBe("switch");
    expect(planRetry("model", 1).advice).toContain("完整单文件代码");
    expect(planRetry("param", 1).action).toBe("switch");
    expect(planRetry("param", 1).advice).toContain("核对工具参数");
  });

  it("环境缺失一律停手（重试必败，省一轮白等）", () => {
    expect(planRetry("env", 1).action).toBe("stop");
    expect(planRetry("env", 2).action).toBe("stop");
    expect(planRetry("env", 1).advice).toContain("重试无用");
  });

  it("非法 attempt 按 1 处理，不抛错", () => {
    expect(planRetry("timeout", 0).attempt).toBe(1);
    expect(planRetry("timeout", Number.NaN).attempt).toBe(1);
  });
});

describe("策略战绩", () => {
  it("试一次记一个 tries，救回来再记一个 wins（返回新对象，不改入参）", () => {
    const a = noteStrategy({}, "timeout", false);
    expect(a.timeout).toEqual({ tries: 1, wins: 0 });
    const b = noteStrategy(a, "timeout", false);
    expect(b.timeout).toEqual({ tries: 2, wins: 0 });
    const c = noteStrategy(b, "timeout", true);
    expect(c.timeout).toEqual({ tries: 2, wins: 1 });
    expect(a.timeout).toEqual({ tries: 1, wins: 0 });
  });

  it("文案：没有记录返回空串，有记录给出「N 试 M 胜」", () => {
    expect(formatStrategyLine({}, "model")).toBe("");
    expect(formatStrategyLine({ model: { tries: 0, wins: 0 } }, "model")).toBe("");
    expect(formatStrategyLine({ model: { tries: 3, wins: 2 } }, "model")).toBe("model 3 试 2 胜");
  });

  it("落盘后能读回；损坏数据当空，不阻断流水线", () => {
    saveStrategyStats({});
    localStorage.removeItem("webtoexe.strategy.stats");
    expect(readStrategyStats()).toEqual({});
    saveStrategyStats(noteStrategy({}, "env", false));
    expect(readStrategyStats().env).toEqual({ tries: 1, wins: 0 });
    localStorage.setItem("webtoexe.strategy.stats", "{坏掉的");
    expect(readStrategyStats()).toEqual({});
  });
});
