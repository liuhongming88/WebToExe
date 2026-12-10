// 游戏开发技能包（awesome-gamedev-agent-skills v2.0.0 移植）接入契约。
//
// 接入方式的取舍（这条是本任务的核心决策，别被后人改回去）：
//   79 个技能的 frontmatter 合计约 3.4 万字符。若按常规「技能包目录」平铺在 skills/ 下，
//   get_skills() 会把 80 张卡全塞进主脑**每轮**常驻清单 —— 每做一次 PPT 都要背 3 万字符游戏知识。
//   所以做成：
//     skills/gamedev/<id>/SKILL.md   ← 包体（顶层 gamedev 目录没有 SKILL.md，扫不到，零常驻开销）
//     gamedev_router.md             ← 内置散装技能，唯一常驻入口（引擎指纹 + 79 条索引）
//   全文靠 read_skill 的 gamedev 命名空间回退 + load_tool 按 id 精确读取。
//
// 这条链任何一环断了都会「看着装了但智能体永远不调用」，因此逐环锁死。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { matchSkillRoute } from "../src/utils/skillRoute";

// I/O 重：遍历读 80 个 SKILL.md，277 文件并行下会超默认 5s（2026-12-10）——仅本文件放宽
vi.setConfig({ testTimeout: 60_000 });

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const RES = "src-tauri/resources/gamedev";

describe("游戏开发技能包接入", () => {
  it("包体完整：79 个技能 + 路由器，每个都有 SKILL.md 与 frontmatter", () => {
    const dirs = readdirSync(resolve(process.cwd(), RES), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(dirs.length).toBe(80);
    let n = 0;
    for (const id of dirs) {
      const p = resolve(process.cwd(), RES, id, "SKILL.md");
      expect(existsSync(p), `${id} 缺少 SKILL.md`).toBe(true);
      const body = read(`${RES}/${id}/SKILL.md`);
      expect(body.startsWith("---"), `${id} 缺少 frontmatter`).toBe(true);
      expect(body.length).toBeGreaterThan(1000);
      n += 1;
    }
    expect(n).toBe(80);
  });

  it("12 个引擎全覆盖（缺引擎 = 路由直接失效）", () => {
    const ids = readdirSync(resolve(process.cwd(), RES), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const prefix of [
      "godot-",
      "unity-",
      "unreal-",
      "phaser-",
      "pixijs-",
      "threejs-",
      "bevy-",
      "pygame-",
      "love2d-",
      "defold-",
      "roblox-",
      "ebitengine-",
    ]) {
      expect(ids.some((i) => i.startsWith(prefix)), `缺少 ${prefix}* 技能`).toBe(true);
    }
  });

  it("路由器正文：指纹表 + 只加载 2–3 个 + 版本基线 + 加载动作", () => {
    const md = read(`${RES}/_router.md`);
    expect(md).toContain("name: gamedev_router");
    // 铁律：只加载 2–3 个（防止一次塞 5 个技能互相打架）
    expect(md).toContain("只加载 2–3 个");
    // 加载动作契约（主脑 loop 只认这两个入口）
    expect(md).toContain('"action":"load_tool"');
    expect(md).toContain("[技能:");
    // 版本基线：引擎版本对不上时示例 API 会错，必须写明
    expect(md).toContain("Godot 4.7.2");
    expect(md).toContain("Unity 6.3 LTS");
    expect(md).toContain("Unreal Engine 5.8");
    expect(md).toContain("three.js r187");
    // 指纹表必须能被模型直接比对
    expect(md).toContain("project.godot");
    expect(md).toContain("*.uproject");
    // 79 条索引一条不少
    const indexLines = md.split("\n").filter((l) => /^- [a-z0-9-]+ — /.test(l.trim()));
    expect(indexLines.length).toBe(79);
  });

  it("Rust 侧：包体释放 + 命名空间回退 + 常驻清单不膨胀", () => {
    const gd = read("src-tauri/src/gamedev_skills.rs");
    expect(gd).toContain("pub const PACK_VERSION");
    expect(gd).toContain("pub fn ensure_gamedev_skills");
    expect(gd).toContain('join("gamedev")');
    // 80 个 include_str（79 技能 + router/SKILL.md）
    expect(gd.match(/include_str!\("\.\.\/resources\/gamedev\//g)?.length).toBe(80);

    const sk = read("src-tauri/src/skills.rs");
    // 路由器是唯一常驻入口
    expect(sk).toContain('"gamedev_router"');
    expect(sk).toContain('("gamedev_router.md", GAMEDEV_ROUTER_MD)');
    // 正文常量已拆到 skills/builtin_docs.rs（skills.rs 只留清单与逻辑），include_str 在子模块
    const docs = read("src-tauri/src/skills/builtin_docs.rs");
    expect(docs).toContain('include_str!("../../resources/gamedev/_router.md")');
    // 全文读取回退到包体命名空间
    expect(sk).toContain('dir.join("gamedev").join(&name).join("SKILL.md")');

    const lib = read("src-tauri/src/lib.rs");
    expect(lib).toContain("gamedev_skills::ensure_gamedev_skills()");

    const brain = read("src-tauri/src/brain.rs");
    // id 注册进 known，否则 [技能:<id>] 会被 extract_skill_refs 丢掉
    expect(brain).toContain("crate::gamedev_skills::skills()");
    // 28 个技能超 1 万字，按原护栏会把正文后段切掉
    expect(brain).toContain("MAX_GAMEDEV_SKILL_PROMPT_CHARS: usize = 18_000");
  });

  it("前端自动路由：游戏任务命中 gamedev_router，且预算够装下指纹表", () => {
    const raw = JSON.parse(read("src/data/skillRoute.json")) as {
      rules: Array<{ id: string; mode: string; priority?: number; budget?: number; triggers: unknown }>;
    };
    const rule = raw.rules.find((r) => r.id === "gamedev_router");
    expect(rule, "skillRoute.json 缺少 gamedev_router 规则").toBeTruthy();
    expect(rule!.mode).toBe("prompt-mount");
    expect(rule!.priority).toBeGreaterThanOrEqual(80);
    // 默认 900 字护栏只够装完铁律，指纹表和索引会被截断
    expect(rule!.budget ?? 0).toBeGreaterThanOrEqual(10_000);
  });

  it("挂载层认 budget 字段（否则规则里写了也不生效）", () => {
    const mount = read("src/utils/skillMount.ts");
    expect(mount).toContain("routed.budget");
    const route = read("src/utils/skillRoute.ts");
    expect(route).toContain("budget?: number");
    expect(route).toContain("budget: rule.budget");
  });
});

describe("游戏开发自动路由（真跑匹配逻辑）", () => {
  const installed = ["gamedev_router", "uizze-ui", "dev-expert-pro"];

  it("点名引擎的请求自动命中 gamedev_router", () => {
    for (const q of [
      "帮我在 Godot 里做一个平台跳跃游戏，玩家二段跳",
      "Unity 6 的这个角色控制器怎么改成俯视 8 方向移动",
      "用 three.js 搭一个 3D 场景，加载 gltf 模型",
      "做个肉鸽小游戏，随机生成地牢",
      "这个游戏掉帧，帮我看看性能优化",
    ]) {
      const m = matchSkillRoute(q, installed);
      expect(m?.id, `「${q}」应命中 gamedev_router`).toBe("gamedev_router");
    }
  });

  it("非游戏任务不误触发（宁可少挂，不许乱挂）", () => {
    for (const q of [
      "把这个 Excel 表清洗一下再出个汇总",
      "写一份季度经营分析报告",
      "帮我算一下这个算法题的时间复杂度",
      "这台电脑开机蓝屏，帮我查日志",
    ]) {
      const m = matchSkillRoute(q, installed);
      expect(m?.id ?? "", `「${q}」不该命中游戏路由`).not.toBe("gamedev_router");
    }
  });

  it("技能未安装时绝不给模型入口（安全边界不变）", () => {
    const m = matchSkillRoute("帮我在 Godot 里做一个平台跳跃游戏", ["uizze-ui"]);
    expect(m?.id ?? "").not.toBe("gamedev_router");
  });
});
