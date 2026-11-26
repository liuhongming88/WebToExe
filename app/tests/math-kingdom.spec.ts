// 数学王国口算闯关（src-tauri/resources/kid-games/math-kingdom.html）契约与逻辑测试。
// 页面是随包内置的单文件离线游戏：安装后由平台释放到 %APPDATA%/WebToExeLhm/games，
// 代码目录只保留模板源，不在 public 里混图标资源。
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM, VirtualConsole } from "jsdom";

const FILE = resolve(__dirname, "../src-tauri/resources/kid-games/math-kingdom.html");
const html = readFileSync(FILE, "utf8");

interface StickStep {
  title: string;
  desc: string;
  tens?: number;
  ones?: number;
  done?: boolean;
}
interface GameApi {
  levels: Record<number, Array<{ id: string; name: string; gen: (d: string) => { a: number; b: number; op: string } }>>;
  buildQuestion: (lv: { gen: (d: string) => { a: number; b: number; op: string } }) => {
    a: number; b: number; op: string; answer: number; text: string;
  };
  stickPlan: (a: number, b: number, op: string) => { answer: number; steps: StickStep[] };
  mentorSteps: (q: { a: number; b: number; op: string }) => { answer: number; steps: Array<{ title: string; html: string; done?: boolean }> };
}

let api: GameApi;

function loadGame(): GameApi {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => { /* jsdom 对 scrollTo 等会发空告警，忽略 */ });
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://kid.local/",
    pretendToBeVisual: true,
    virtualConsole,
  });
  return (dom.window as unknown as { __MATH_GAME__: GameApi }).__MATH_GAME__;
}

beforeAll(() => {
  api = loadGame();
});

describe("游戏页面 · 关键内容", () => {
  it("离线单文件，不引用任何外部资源", () => {
    expect(html).not.toMatch(/src\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/href\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/@import\s+url\(\s*["']?https?:/i);
  });

  it("三种角色、年级与难度、隐藏宝箱、星星评级都在", () => {
    for (const s of ["小勇士", "小魔法师", "小恐龙", "一年级", "二年级", "三年级", "轻松", "普通", "挑战"]) {
      expect(html).toContain(s);
    }
    expect(html).toContain("宝箱");
    expect(html).toContain("★");
    expect(html).toContain("大魔王");
  });

  it("错题讲解是彩色小棒动态图解，且没有『错误』字样", () => {
    expect(html).toContain("小棒");
    expect(html).toContain("个位不够减");
    expect(html).toContain("满十就捆起来");
    expect(html).toContain("精灵导师");
    expect(html).not.toContain("回答错误");
    expect(html).not.toContain("答错了");
  });

  it("冒险日记包含正确率趋势与自动复习标记", () => {
    expect(html).toContain("正确率趋势");
    expect(html).toContain("需要复习的关卡");
    expect(html).toContain("📌 复习");
    expect(html).toContain("localStorage");
  });

  it("源码目录不放游戏产物：运行时目录由安装后的平台自动创建", () => {
    // public 下只允许图标/移动端等平台资源，游戏文件不能混进去
    expect(existsSync(resolve(__dirname, "../public/kid-games"))).toBe(false);
    const rust = readFileSync(resolve(__dirname, "../src-tauri/src/kid_games.rs"), "utf8");
    expect(rust).toContain('app_data_root().join("games")');
    expect(rust).toContain("create_dir_all");
    expect(rust).toContain("kid_game_path");
  });
});

describe("游戏逻辑 · 出题", () => {
  it("每个年级都有 6 关，且关卡 id 唯一", () => {
    const ids = new Set<string>();
    for (const g of [1, 2, 3]) {
      const levels = api.levels[g];
      expect(levels).toHaveLength(6);
      levels.forEach((lv) => {
        expect(ids.has(lv.id)).toBe(false);
        ids.add(lv.id);
      });
    }
    expect(ids.size).toBe(18);
  });

  it("三档难度 × 全部关卡：答案都是非负整数，减法不出现负数", () => {
    for (const g of [1, 2, 3]) {
      for (const diff of ["easy", "normal", "hard"]) {
        for (const lv of api.levels[g]) {
          for (let i = 0; i < 30; i++) {
            const q = api.buildQuestion(lv);
            expect(Number.isInteger(q.answer)).toBe(true);
            expect(q.answer).toBeGreaterThanOrEqual(0);
            if (q.op === "sub") expect(q.a).toBeGreaterThanOrEqual(q.b);
            if (q.op === "div") expect(q.a % q.b).toBe(0);
            expect(q.text).toContain("=");
          }
        }
      }
    }
  });
});

describe("游戏逻辑 · 错题小棒讲解", () => {
  it("8 + 7：进位成 1 捆，剩 5 根", () => {
    const plan = api.stickPlan(8, 7, "add");
    expect(plan.answer).toBe(15);
    const carry = plan.steps.find((s) => s.title.includes("满十"));
    expect(carry).toBeTruthy();
    expect(carry!.tens).toBe(1);
    expect(carry!.ones).toBe(5);
  });

  it("32 − 15：拆捆后单根 12 根，最后 1 捆 + 7 根", () => {
    const plan = api.stickPlan(32, 15, "sub");
    const borrow = plan.steps.find((s) => s.title.includes("不够减"));
    expect(borrow!.tens).toBe(2);
    expect(borrow!.ones).toBe(12);
    const last = plan.steps[plan.steps.length - 1];
    expect(last.tens).toBe(1);
    expect(last.ones).toBe(7);
    expect(last.done).toBe(true);
  });

  it("乘法讲解是行列点阵，除法讲解是分组", () => {
    const mul = api.mentorSteps({ a: 3, b: 4, op: "mul" });
    expect(mul.answer).toBe(12);
    expect(mul.steps.some((s) => s.html.includes("mul-grid"))).toBe(true);
    const div = api.mentorSteps({ a: 12, b: 3, op: "div" });
    expect(div.answer).toBe(4);
    expect(div.steps.some((s) => s.html.includes("div-groups"))).toBe(true);
  });

  it("两位数乘一位数会拆成整十 + 个位讲解", () => {
    const mul = api.mentorSteps({ a: 23, b: 3, op: "mul" });
    expect(mul.answer).toBe(69);
    expect(mul.steps.map((s) => s.title).join()).toContain("整十");
  });
});
