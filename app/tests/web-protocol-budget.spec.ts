// 首轮网页协议预算：确保「协议 + 任务规格」能整条塞进网页输入框，
// 不再被 Rust 的 3000 字阈值拆成 Part 1/4 ~ 4/4。
import { describe, expect, it } from "vitest";
import {
  fitProtocolBudget,
  exceedsSingleMessage,
  WEB_SINGLE_MSG_BUDGET,
} from "../src/utils/webProtocolBudget";

const CORE = "【身份】单文件 H5 专家\n【铁律】只输出代码\n【用户需求】做一个倒计时";
const SPEC = "【任务规格】\n- 验收：倒计时可暂停\n- 边界：输入 0 不崩溃";

describe("webProtocolBudget", () => {
  it("预算内保留任务规格，并插在需求之前", () => {
    const out = fitProtocolBudget(CORE, SPEC, 500);
    expect(out).toContain("【任务规格】");
    expect(out.indexOf("【任务规格】")).toBeLessThan(out.indexOf("【用户需求】"));
  });

  it("任务规格放不下时退回不含规格的最小内核", () => {
    const out = fitProtocolBudget(CORE, SPEC, CORE.length + 5);
    expect(out).toBe(CORE);
    expect(out).not.toContain("【任务规格】");
  });

  it("没有【用户需求】锚点时不做插入", () => {
    expect(fitProtocolBudget("无锚点协议", SPEC, 9999)).toBe("无锚点协议");
  });

  it("超预算判定使用同一阈值", () => {
    expect(exceedsSingleMessage("x".repeat(WEB_SINGLE_MSG_BUDGET))).toBe(false);
    expect(exceedsSingleMessage("x".repeat(WEB_SINGLE_MSG_BUDGET + 1))).toBe(true);
  });
});
