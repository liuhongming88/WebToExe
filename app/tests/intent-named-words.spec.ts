import { describe, expect, it } from "vitest";
import { buildIntentContract, mechanicalCheck } from "../src/utils/intentContract";

// 真机 11-19 复核过的两个冤枉场景（开发者模式复合指令）：
//   需求「新建 src/snake.cpp 写一个能跑的控制台版贪吃蛇」→ 产物是 C++ exe，
//   类名是 class Snake，二进制里没有「贪吃蛇」三个中文字；
//   但项目目录里残留着上一轮的数据大屏 index.html，
//   于是 has_required_words 被当成「文本交付物」去查中文词 → 判「一个需求词都找不到」。
describe("intentContract · 点名对象词不该冤杀 C++ 产物", () => {
  const need =
    "帮我做三件事：1) 在当前项目里新建 src/snake.cpp，写一个能跑的控制台版贪吃蛇；2) 统计项目里所有文件的行数，告诉我行数最多的那个文件；3) 用 g++ 编译出 snake.exe 并运行 3 秒验证不崩。";

  const cppCode = `#include <iostream>\nclass Snake { int len = 3; };\nint main(){ Snake s; return 0; }`;

  it("C++ 交付物：requirements_word 检查应 skip，而不是因为缺中文判死", () => {
    const contract = buildIntentContract(need, { language: "cpp", uiType: "console" });
    const res = mechanicalCheck(contract, {
      files: [
        { path: "src/main.cpp", size: cppCode.length, content: cppCode },
        // 上一轮残留的网页，正是它把任务误判成「文本交付物」
        { path: "src/index.html", size: 100, content: "<html><body>old dashboard</body></html>" },
      ],
      compiled: true,
      runOk: true,
    });
    const ids = res.failures.map((f) => f.id);
    expect(ids).not.toContain("has_required_words");
  });

  it("英文别名算命中：贪吃蛇 ↔ snake", () => {
    const contract = buildIntentContract("用 H5 写一个贪吃蛇小游戏", { language: "html" });
    const html = "<html><body><script>class Snake{}</script></body></html>";
    const res = mechanicalCheck(contract, {
      files: [{ path: "src/index.html", size: html.length, content: html }],
      compiled: true,
      runOk: true,
    });
    expect(res.failures.map((f) => f.id)).not.toContain("has_required_words");
  });

  it("网页交付物依然要查词：需求要大屏、产物只有 hello，仍判不通过", () => {
    const contract = buildIntentContract("帮我做一个深色数据大屏", { language: "html" });
    const html = "<html><body><h1>hello</h1><script>console.log(1)</script></body></html>";
    const res = mechanicalCheck(contract, {
      files: [{ path: "src/index.html", size: html.length, content: html }],
      compiled: true,
      runOk: true,
    });
    expect(res.failures.map((f) => f.id)).toContain("has_required_words");
  });
});
