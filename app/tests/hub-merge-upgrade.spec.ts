// 2026-11-22 扩展中心去重合并 + 能力升级的接线契约。
//
// 覆盖四件事（都是「接线型」改动，任何一处被拆掉功能就静默失效）：
// ① 发现技能 + 天梯热榜合并、算力调度 + 巡航引擎合并（旧 id 别名直达）；
// ② 提示词「一键存为技能」：prompt_get 全文 + save_prompt_skill 落盘 + 前端按钮；
// ③ 本地专家技能目录关联：list/add/remove_skill_root 三命令 + 只读外部合并；
// ④ 福利卡七彩左右扫描 + 立体阴影 + 激活动效。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const HUB = "../src/components/ExtensionHub.vue";
const INVOKE = "../src/api/modules/skills.ts";
const API_TYPES = "../src/api/types.ts";
const LIB_RS = "../src-tauri/src/lib.rs";
const SKILLS_RS = "../src-tauri/src/skills.rs";
const PROMPT_RS = "../src-tauri/src/commands/prompt_mcp.rs";
const WELFARE_PANEL = "../src/components/hub/TokenWelfarePanel.vue";

describe("扩展中心 Tab 合并（发现+热榜 / 算力+巡航）", () => {
  it("rank / cruise 不再是独立 Tab，旧 id 由别名直达合并后的页", () => {
    const src = read(HUB);
    expect(src).not.toContain('{ id: "rank", label:');
    expect(src).not.toContain('{ id: "cruise", label:');
    expect(src).toContain('rank: "discover"');
    expect(src).toContain('cruise: "models"');
    // focusTab / switchTab 都必须走归一化，外部旧入口不哑火
    expect(src).toContain("activeTab.value = normalizeTab(id)");
    expect(src).toContain("const target = normalizeTab(id)");
  });

  it("热榜内嵌进发现技能页（置顶），巡航内嵌进算力调度页", () => {
    const src = read(HUB);
    const discoverAt = src.indexOf('v-show="activeTab === \'discover\'"');
    const rankAt = src.indexOf("<SkillRankPanel />");
    const discoverEnd = src.indexOf('v-show="activeTab === \'mobile\'"');
    expect(discoverAt).toBeGreaterThan(-1);
    expect(rankAt).toBeGreaterThan(discoverAt);
    expect(rankAt).toBeLessThan(discoverEnd);
    const modelsAt = src.indexOf('v-show="activeTab === \'models\'"');
    const cruiseAt = src.indexOf("<CruiseConsole");
    const mcpAt = src.indexOf('v-show="activeTab === \'mcp\'"');
    expect(cruiseAt).toBeGreaterThan(modelsAt);
    expect(cruiseAt).toBeLessThan(mcpAt);
    // 独立区块已删：不允许再出现 rank / cruise 的 v-show 区块
    expect(src).not.toContain('v-show="activeTab === \'rank\'"');
    expect(src).not.toContain('v-show="activeTab === \'cruise\'"');
  });
});

// V8.4.46 两页分工：算力调度 = 免费池运行态（健康/水位/切换），Token 福利 = 免费池补给（领取/核实/雷达）。
// 两边都必须服务于网关免费池，但同一件事只能有一个入口 —— 契约一旦回退就立刻红。
describe("Token 福利 / 算力调度 分工（免费池补给 vs 运行态）", () => {
  const CRUISE = "../src/components/hub/CruiseConsole.vue";

  it("算力调度保留节点健康与额度水位，领取下拉收口到 Token 福利", () => {
    const hub = read(HUB);
    expect(hub).toContain("ProviderPoolBlock");
    expect(hub).toContain("今日额度");
    const cruise = read(CRUISE);
    expect(cruise).not.toContain("一键自动领取");
    expect(cruise).toContain("emit('open-welfare')");
    expect(hub).toContain('@open-welfare="switchTab(\'token\')"');
  });

  it("Token 福利只做免费池补给：保留个人福利金，水位/今日额度不再重复", () => {
    const tw = read(WELFARE_PANEL);
    expect(tw).toContain("个人福利金");
    expect(tw).toContain("见【算力调度】页");
    expect(tw).not.toContain("免费池节点水位");
    expect(tw).not.toContain("平台今日赠送额度");
  });
});

// 🧪 免费池自检按钮：内部开发用，正式包必须自动隐藏（import.meta.env.DEV），
// 且后端一定是真打本地网关 model=auto（不是假成功）。
describe("免费池自检按钮（仅开发构建）", () => {
  it("前端按钮由 import.meta.env.DEV 控制，正式包不渲染", () => {
    const hub = read(HUB);
    expect(hub).toContain("const DEV_ONLY = import.meta.env.DEV");
    expect(hub).toContain('v-if="DEV_ONLY"');
    expect(hub).toContain("免费池测试");
    expect(hub).toContain("api.freePoolSelftest()");
  });

  it("后端 free_pool_selftest 已注册，真实请求本地网关 model=auto", () => {
    const gw = read("../src-tauri/src/commands/gateway.rs");
    expect(gw).toContain("pub async fn free_pool_selftest");
    expect(gw).toContain('"model": "auto"');
    expect(gw).toContain("/v1/chat/completions");
    expect(read(LIB_RS)).toContain("commands::gateway::free_pool_selftest");
  });
});

// 2026-11-23：Gitee 匿名搜索 403 → 设置项补 Token；终端 🐑/💰 改为双图标直选线路。
describe("技能搜索源设置 + 终端线路双图标", () => {
  it("设置项：BuildPanel 有 Gitee Token 输入/保存，后端带 access_token 搜索", () => {
    const bp = read("../src/components/settings/BuildPanel.vue");
    expect(bp).toContain("技能搜索源 · Gitee Token");
    expect(bp).toContain("api.setGiteeSearchToken");
    expect(read(LIB_RS)).toContain("skills::set_gitee_search_token");
    const skills = read(SKILLS_RS);
    expect(skills).toContain("pub fn gitee_search_token()");
    expect(skills).toContain("&access_token=");
    expect(skills).toContain("search_sources.json");
  });

  it("🐑/💰 单切换按钮已上移到底部控制坞：点一下弹确认框，确认切 API 未配置则跳设置页", () => {
    const dock = read("../src/components/workbench/FloatingDock.vue");
    expect(dock).toContain("toggleRoute");
    expect(dock).toContain("activatePrivateProvider");
    expect(dock).toContain("已开启 API 通道");
    expect(dock).toMatch(/router\.push\("\/settings\?tab=models"\)/);
    const dev = read("../src/components/dev/DevTerminal.vue");
    expect(dev).not.toContain("toggleRoute");
  });
});

describe("提示词一键存为技能", () => {
  it("后端：prompt_get 拉全文 + save_prompt_skill 原子写技能包，均已注册", () => {
    const lib = read(LIB_RS);
    expect(lib).toContain("commands::prompt_mcp::prompt_get");
    expect(lib).toContain("skills::save_prompt_skill");
    const pm = read(PROMPT_RS);
    expect(pm).toContain("pub async fn prompt_get(");
    expect(pm).toContain('"get_prompt"');
    expect(pm).toContain("fn extract_prompt_content");
    const sk = read(SKILLS_RS);
    expect(sk).toContain("pub async fn save_prompt_skill(");
    // staging 原子写范式 + prompt- 命名空间 + 1MB 红线
    expect(sk).toContain(".staging-");
    expect(sk).toContain('format!("prompt-{base}")');
    expect(sk).toContain("MAX_SKILL_BYTES");
  });

  it("前端：invoke 封装 + 提示词卡片「存为技能」按钮 + 全文失败降级预览", () => {
    const inv = read(INVOKE) + read(API_TYPES);
    expect(inv).toContain('"save_prompt_skill"');
    expect(inv).toContain('"prompt_get"');
    expect(inv).toContain("interface PromptGetResult");
    const src = read(HUB);
    expect(src).toContain("savePromptAsSkill");
    expect(src).toContain("prompt-save-btn");
    expect(src).toContain("存为技能");
    expect(src).toContain("api.promptGet(");
    expect(src).toContain("api.savePromptSkill(");
    // 降级必须如实告知（不能把半截预览当全文静默存进去）
    expect(src).toContain("暂存预览内容");
    // 存完刷新技能库，技能库 / @技能 立刻可见
    expect(src).toContain("useSkillsStore().ensure()");
  });
});

describe("本地专家技能目录关联（桌面 SKILL 多文件专家包）", () => {
  it("后端：三命令注册 + 只读外部合并 + 持久化 skill_roots.json", () => {
    const lib = read(LIB_RS);
    expect(lib).toContain("skills::list_skill_roots");
    expect(lib).toContain("skills::add_skill_root");
    expect(lib).toContain("skills::remove_skill_root");
    const sk = read(SKILLS_RS);
    expect(sk).toContain("fn user_skill_roots()");
    expect(sk).toContain("skill_roots.json");
    // 用户关联目录必须并进外部只读扫描（ext__ 前缀，绝不写回源目录）
    const at = sk.indexOf("fn external_skills_dirs()");
    const fn = sk.slice(at, at + 1400);
    expect(fn).toContain("user_skill_roots()");
    expect(sk).toContain("SKILL_ROOT_INVALID");
  });

  it("前端：invoke 封装 + 专家团队页「关联本地专家技能目录」按钮", () => {
    const inv = read(INVOKE);
    expect(inv).toContain('"list_skill_roots"');
    expect(inv).toContain('"add_skill_root"');
    expect(inv).toContain('"remove_skill_root"');
    const src = read(HUB);
    expect(src).toContain("importExpertRoots");
    expect(src).toContain("expert-root-btn");
    expect(src).toContain("关联本地专家技能目录");
    expect(src).toContain("api.addSkillRoot(");
    expect(src).toContain("directory: true");
  });
});

describe("福利卡视觉升级（七彩左右扫描 + 立体阴影 + 激活动效）", () => {
  it("七彩光带水平往返扫描（不是旧版单向斜扫）", () => {
    const src = read(WELFARE_PANEL);
    // 彩虹色带：红橙黄绿蓝紫都在渐变里
    for (const c of ["255, 90, 90", "255, 180, 60", "255, 240, 100", "90, 220, 130", "80, 170, 255", "170, 100, 255"]) {
      expect(src).toContain(c);
    }
    // 水平渐变 + 左右往返关键帧
    expect(src).toMatch(/\.tw-shine\s*\{[\s\S]*?linear-gradient\(\s*90deg/);
    expect(src).toMatch(/@keyframes tw-shine-sweep\s*\{[\s\S]*?50%\s*\{\s*transform:\s*translateX\(120%\)/);
    expect(src).toMatch(/@keyframes tw-shine-sweep\s*\{[\s\S]*?100%\s*\{\s*transform:\s*translateX\(-120%\)/);
  });

  it("立体阴影（多层投影 + hover 抬起）与激活爆点联动", () => {
    const src = read(WELFARE_PANEL);
    // 正反面都有多层立体投影
    expect(src).toMatch(/\.tw-front\s*\{[\s\S]*?0 12px 26px/);
    expect(src).toMatch(/\.tw-back\s*\{[\s\S]*?0 12px 26px/);
    // hover 抬起 + 阴影加深
    expect(src).toContain(".tw-card-wrap:hover { transform: translateY(-5px) scale(1.02); }");
    expect(src).toContain(".tw-card-wrap:hover .tw-face");
    // 激活（领取成功）瞬间扫光提速拉满，原有爆点动画保留
    expect(src).toContain(".tw-card-wrap.is-flashing .tw-shine");
    expect(src).toContain("tw-claim-burst");
    expect(src).toContain("tw-claim-ring");
  });
});