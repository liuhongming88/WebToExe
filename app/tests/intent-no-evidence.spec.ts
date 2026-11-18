import { describe, expect, it } from "vitest";
import { buildIntentContract, mechanicalCheck } from "../src/utils/intentContract";

// 真机 11-19 第三轮：devmode.buildExisting（已有项目直接编译）调用验收时
// 只传了 { path: 产物路径, content: "" }，等于拿零证据查中文需求词 → 每个复合指令都判死。
// 原则：上下文缺失记 skipped（不冒充通过），但绝不因为没证据就一票否决。
describe("intentContract · 零证据时不许冤杀（skipped 不是失败）", () => {
  it("产物路径 + 空内容 → has_required_words 记 skipped", () => {
    const contract = buildIntentContract("用 g++ 编译出 snake.exe，写一个贪吃蛇", { language: "cpp" });
    const res = mechanicalCheck(contract, {
      files: [{ path: "dist/snake.exe", size: 2466, content: "" }],
      compiled: true,
      runOk: true,
    });
    expect(res.failures.map((f) => f.id)).not.toContain("has_required_words");
    expect(res.skipped).toContain("has_required_words");
  });

  it("即使 language 报错成 html，本轮落了 .cpp 也不查中文词", () => {
    const contract = buildIntentContract("写一个控制台贪吃蛇", { language: "html" });
    const res = mechanicalCheck(contract, {
      files: [{ path: "src/main.cpp", size: 3000, content: "class Snake{}; int main(){return 0;}" }],
      compiled: true,
      runOk: true,
    });
    expect(res.failures.map((f) => f.id)).not.toContain("has_required_words");
  });
});
