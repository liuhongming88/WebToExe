// 专家中心 + 联邦报告接入的契约测试。
//
// 这两条链路都是「接线型」功能：数据文件、注册表、路由分支、Tauri 命令四处
// 任何一处被拆掉，功能就静默失效。用源码/JSON 契约守住，跑得飞快。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const EXPERTS = "../public/experts.json";
const EMPLOYEE = "../src/stores/employee.ts";
const HUB = "../src/components/ExtensionHub.vue";
const TEAM = "../src/components/hub/TeamPanel.vue";
const BUILD = "../src/stores/build.ts";
const DEVMODE = "../src/stores/devmode.ts";
const INVOKE = "../src/api/modules/system.ts";
const LIB_RS = "../src-tauri/src/lib.rs";
const REPORTS_RS = "../src-tauri/src/reports.rs";

describe("专家中心", () => {
  it("experts.json 至少 6 位专家，字段完整且 id 唯一", () => {
    const doc = JSON.parse(read(EXPERTS)) as {
      version: string;
      experts: Record<string, { id?: string; name?: string; role?: string; prompt?: string }>;
    };
    const list = Object.entries(doc.experts);
    expect(list.length).toBeGreaterThanOrEqual(6);
    const ids = new Set<string>();
    for (const [key, e] of list) {
      const id = e.id ?? key;
      expect(ids.has(id), `专家 id 重复：${id}`).toBe(false);
      ids.add(id);
      expect(e.name, `${id} 缺 name`).toBeTruthy();
      expect(e.role, `${id} 缺 role`).toBeTruthy();
      expect(e.prompt, `${id} 缺 prompt（召唤时无系统人设）`).toBeTruthy();
    }
  });

  it("员工注册表加载 experts.json 并注入人设提示词", () => {
    const src = read(EMPLOYEE);
    expect(src).toContain("experts.json");
    expect(src).toContain("expertPrompts");
    // 专家路由必须是真派发，不能再是「暂无会话通道」
    expect(src).not.toContain("暂无会话通道");
    const at = src.indexOf('if (emp.kind === "expert")');
    expect(at).toBeGreaterThan(-1);
    // 窗口 1200：V9.0.2 起专家分支先挂载声明技能（mountExpertSkill）再注入 persona、派发
    const branch = src.slice(at, at + 1200);
    expect(branch).toContain("expertPrompts");
    expect(branch).toContain("mountExpertSkill");
    expect(branch).toContain("dispatch(");
    expect(src).toContain("dispatchExpert");
  });

  it("专家/团队办公室单入口（原专家团队+办公室合并）：TeamOfficePanel 承载名册/召唤/协作，旧 id 别名直达", () => {
    const src = read(HUB);
    // 合并后只保留 office 一个 Tab，标签「专家/团队办公室」；team/experts/rank/cruise 旧 id 走别名
    expect(src).toContain('{ id: "office", label: "专家/团队办公室"');
    expect(src).not.toContain('{ id: "experts", label:');
    expect(src).not.toContain('{ id: "team", label:');
    expect(src).toContain("TeamOfficePanel");
    expect(src).not.toContain("ExpertCenterPanel />");
    expect(src).toContain('v-show="activeTab === \'office\'"');
    expect(src).not.toContain('v-show="activeTab === \'experts\'"');
    expect(src).not.toContain('v-show="activeTab === \'team\'"');
    expect(src).toContain('team: "office"');
    expect(src).toContain('experts: "office"');
    expect(src).toContain("normalizeTab");
    // 召唤能力必须真的落在团队页里（行内召唤按钮 + 召唤台 + 搜索），否则只是换个页签名字
    const team = read(TEAM);
    expect(team).toContain("team-summon");
    expect(team).toContain("expert-desk");
    expect(team).toContain("pickExpert");
    expect(team).toContain("summonExpert");
    expect(team).toContain("dispatchExpert");
    expect(team).toContain("expert-search");
    // 载入提示：名册拉取期间必须弹用户锁定文案，不再静默卡住
    expect(team).toContain("正在载入专家，请稍后！");
    expect(team).toContain("employee.loading");
    const emp = read(EMPLOYEE);
    expect(emp).toContain("loading: false");
    expect(emp).toContain("loadEmployeesInflight");
  });
});

describe("联邦报告接入", () => {
  it("后端注册 report_issue / status / clear / flush 四个命令", () => {
    const lib = read(LIB_RS);
    expect(lib).toContain("reports::report_issue");
    expect(lib).toContain("reports::report_status");
    expect(lib).toContain("reports::clear_pending_report_cache");
    expect(lib).toContain("reports::flush_reports_now");
    const rs = read(REPORTS_RS);
    expect(rs).toContain("pub fn record_report");
    expect(rs).toContain("reports_pending.json");
    expect(rs).toContain("reports_sent.json");
    // 默认关闭：未配置时明确拒绝，不得静默外发
    expect(rs).toContain("REPORT_DISABLED");
    expect(rs).toContain("MAX_PENDING");
  });

  it("前端 API 与采集落点已接线", () => {
    const inv = read(INVOKE);
    expect(inv).toContain('"report_issue"');
    expect(inv).toContain('"report_status"');
    expect(inv).toContain('"clear_pending_report_cache"');
    expect(inv).toContain('"flush_reports_now"');
    // 真正的失败落点才采集：构建失败（非取消）+ 开发者模式连续修复失败
    const build = read(BUILD);
    expect(build).toContain("useFederationStore().capture");
    expect(build).toContain('stage: "compile"');
    const dev = read(DEVMODE);
    expect(dev).toContain("useFederationStore().capture");
    expect(dev).toContain("dev_compile_failed");
  });
});
