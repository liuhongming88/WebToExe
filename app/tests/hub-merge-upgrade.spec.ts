// 2026-11-22 扩展中心去重合并 + 能力升级的接线契约。
//
// 覆盖三件事（都是「接线型」改动，任何一处被拆掉功能就静默失效）：
// ① 发现技能 + 天梯热榜合并；福利 + 巡航 + 端点 + 模型源统一并入算力调度（旧 id 别名直达）；
// ② 提示词「一键存为技能」：prompt_get 全文 + save_prompt_skill 落盘 + 前端按钮；
// ③ 本地专家技能目录关联：list/add/remove_skill_root 三命令 + 只读外部合并。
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

describe("扩展中心 Tab 合并（发现+热榜 / 福利+巡航+算力）", () => {
  it("rank / cruise / token 不再是独立 Tab，旧 id 由别名直达合并后的页", () => {
    const src = read(HUB);
    expect(src).not.toContain('{ id: "rank", label:');
    expect(src).not.toContain('{ id: "cruise", label:');
    expect(src).not.toContain('{ id: "token", label:');
    expect(src).toContain('rank: "discover"');
    expect(src).toContain('cruise: "models"');
    expect(src).toContain('token: "models"');
    // focusTab / switchTab 都必须走归一化，外部旧入口不哑火（两处调用，不锁局部变量名）
    expect(src).toContain("activeTab.value = normalizeTab(id)");
    expect((src.match(/normalizeTab\(id\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("热榜内嵌发现技能页；福利、端点、模型源和巡航全部内嵌算力调度页", () => {
    const src = read(HUB);
    const discoverAt = src.indexOf('v-show="activeTab === \'discover\'"');
    const rankAt = src.indexOf("<SkillRankPanel />");
    const discoverEnd = src.indexOf('v-show="activeTab === \'mobile\'"');
    expect(discoverAt).toBeGreaterThan(-1);
    expect(rankAt).toBeGreaterThan(discoverAt);
    expect(rankAt).toBeLessThan(discoverEnd);
    const modelsAt = src.indexOf('v-show="activeTab === \'models\'"');
    const mcpAt = src.indexOf('v-show="activeTab === \'mcp\'"');
    for (const marker of ["<CruiseConsole", "<TokenWelfarePanel", "<EndpointCrawlerPanel", "<GatewaySourcesPanel"]) {
      const at = src.indexOf(marker);
      expect(at, marker).toBeGreaterThan(modelsAt);
      expect(at, marker).toBeLessThan(mcpAt);
    }
    expect(src).not.toContain('v-show="activeTab === \'rank\'"');
    expect(src).not.toContain('v-show="activeTab === \'cruise\'"');
    expect(src).not.toContain('v-show="activeTab === \'token\'"');
  });
});

describe("福利与巡航去游戏化（真实活动信息 + 可观测调度）", () => {
  const CRUISE = "../src/components/hub/CruiseConsole.vue";
  const STORE = "../src/stores/tokenWelfare.ts";

  it("保留节点健康、额度水位、冷却切换与同页福利定位", () => {
    const hub = read(HUB);
    expect(hub).toContain("ProviderPoolBlock");
    expect(hub).toContain("今日额度");
    expect(hub).toContain('@open-welfare="focusWelfare"');
    const cruise = read(CRUISE);
    expect(cruise).toContain("emit('open-welfare')");
    expect(cruise).not.toMatch(/白嫖|永不欠费|一键自动领取/);
  });

  it("福利只展示官方活动与接入入口，不再有卡牌、打卡、等级和演示领取", () => {
    const tw = read(WELFARE_PANEL);
    expect(tw).toContain("实际领取与到账额度以平台官方页面和控制台为准");
    expect(tw).toContain("打开官方领取页");
    expect(tw).not.toMatch(/个人福利金|LEVEL_THRESHOLDS|demoStreak|cardLevel|effectiveStreak|一键领取|打卡|点亮|翻牌|盲盒/);
    const store = read(STORE);
    expect(store).not.toMatch(/LEVEL_THRESHOLDS|demoStreak|effectiveStreak|setDemoStreak|welfareClaim|welfareSave/);
    expect(store).toContain("api.welfareRadar()");
    expect(store).toContain("api.welfareSync()");
    const backend = read("../src-tauri/src/commands/welfare.rs");
    expect(backend).not.toMatch(/welfare_claim|welfare_save|last_claim_date|append_claim_event/);
    expect(read("../src/api/modules/welfare.ts")).not.toMatch(/welfareClaim|welfareSave/);
    expect(read("../src-tauri/src/commands/gateway.rs")).not.toContain("个人福利金");
  });
});

// 🧪 免费池自检按钮：内部开发用，正式包必须自动隐藏（import.meta.env.DEV），
// 且后端一定是真打本地网关 model=auto（不是假成功）。
describe("免费池自检按钮（仅开发构建）", () => {
  it("前端按钮由 import.meta.env.DEV 控制，正式包不渲染", () => {
    const hub = read(HUB);
    expect(hub).toContain("import.meta.env.DEV");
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

describe("福利活动视觉边界", () => {
  it("新活动只使用信息标记，不保留集卡翻面和领取爆点动画", () => {
    const src = read(WELFARE_PANEL);
    expect(src).toContain("新发现");
    expect(src).toContain("store.markSeen(c.id)");
    expect(src).not.toMatch(/tw-card-inner|tw-card-wrap|tw-claim-burst|tw-claim-ring|tw-shine|tw-demo/);
  });
});