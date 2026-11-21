// V8.5.1 意图路由修复的验收测试。
//
// 两个硬指标：
//   1) mode=web 的需求，技能绝不允许是 cpp_*（历史 Bug：医院挂号系统被当成 C++ 控制台）；
//   2) 20 条日常需求里，正确落到「该落的地方」的必须 ≥ 17 条（改前只有 9 条）。
import { describe, expect, it } from "vitest";
import { analyzeIntent } from "../src/stores/requirement";
import { matchSkillRoute } from "../src/utils/skillRoute";

const AVAILABLE = [
  "cpp_console",
  "cpp_console_utf8",
  "cpp_gui",
  "cpp_gui_beautifier",
  "cpp_qt",
  "python",
  "mobile_web",
  "bigdata_dashboard",
  "kid_game_ui",
  "uizze-ui",
  "dev-expert-pro",
  "grilling",
  "tdd",
  "verification-loop",
  "cpp-coding-standards",
  "codebase-design",
  "domain-modeling",
  "improve-codebase-architecture",
];

type Case = { req: string; want: string[] | "third-party"; title?: string };

const CASES: Case[] = [
  { req: "做个鸳鸯火锅点单小程序", want: ["mobile_web"] },
  { req: "写个个人博客网站", want: ["mobile_web"] },
  { req: "帮我做个贪吃蛇游戏", want: ["mobile_web"] },
  { req: "给公司做一份月度经营报表", want: ["mobile_web", "bigdata_dashboard"] },
  { req: "做个员工考勤管理系统", want: ["mobile_web"] },
  { req: "写个微信小程序记账", want: ["mobile_web"] },
  { req: "做一个新能源充电运营数据大屏", want: ["bigdata_dashboard"] },
  { req: "帮我把这个 Excel 做成可视化图表", want: ["python"] },
  { req: "做个 App 登录页", want: ["mobile_web"] },
  { req: "生成一张活动海报", want: ["mobile_web"] },
  { req: "写个 Python 爬虫", want: ["python"] },
  { req: "实现一个快速排序算法", want: ["cpp_console", "cpp_console_utf8"] },
  { req: "做个 Windows 桌面小工具", want: ["cpp_gui", "cpp_console"] },
  { req: "写个 Vue 后台管理系统", want: ["mobile_web"] },
  { req: "做一个医院预约挂号系统", want: ["mobile_web"] },
  { req: "设计一个产品落地页", want: ["mobile_web"] },
  { req: "做个数据大屏给领导汇报", want: ["bigdata_dashboard"] },
  { req: "修一下这个越界崩溃的 bug", want: ["cpp_console", "python"] },
  { req: "帮我写个 SQL 联表查询", want: ["python", "cpp_console"] },
  { req: "用 @grilling 拷问我的架构方案", want: "third-party" },
];

describe("V8.5.1 意图路由", () => {
  it("web 模式永不落 C++ 技能", () => {
    for (const c of CASES) {
      const r = analyzeIntent(c.req, AVAILABLE) as any;
      if (r.mode === "web") {
        expect(String(r.skill).startsWith("cpp_"), `${c.req} → ${r.skill}`).toBe(false);
      }
    }
  });

  it("20 条高频需求命中率 ≥ 17/20", () => {
    let ok = 0;
    const miss: string[] = [];
    for (const c of CASES) {
      const r = analyzeIntent(c.req, AVAILABLE) as any;
      if (c.want === "third-party") {
        // 兜底后由 skillRoute 接管（select 模式）；这里校验它确实被识别出来
        const routed = matchSkillRoute(c.req, AVAILABLE);
        if (routed?.id === "grilling") ok++;
        else miss.push(`${c.req}（未命中 grilling）`);
        continue;
      }
      const want = c.want as string[];
      if (want.includes(String(r.skill))) ok++;
      else miss.push(`${c.req} → ${r.skill || "(空)"} / 期望 ${want.join("|")}`);
    }
    if (miss.length) console.log("未命中：\n" + miss.join("\n"));
    expect(ok, `命中 ${ok}/20`).toBeGreaterThanOrEqual(17);
  });

  it("L5 兜底的 reason 不再写「回落 cpp_console」", () => {
    const r = analyzeIntent("帮我弄一个不知道要什么的东西", AVAILABLE) as any;
    expect(r.layer).toMatch(/L5/);
    expect(r.reason).not.toMatch(/cpp_console/);
    expect(r.skill === "" || r.skill === "mobile_web" || r.skill === "web_exe").toBe(true);
  });
});
