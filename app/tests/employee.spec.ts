import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  nameAlias,
  matchMention,
  resolveMention,
  parseEmployeeMention,
  activeMentionToken,
  mentionCandidates,
  highlightMentions,
  useEmployeeStore,
  type EmployeeMeta,
} from "../src/stores/employee";
import { useChatStore } from "../src/stores/chat";

// 对齐 P0 协议 §7.1：员工 id 基准 = agent_registry.json agents.<id> 键（实测 6 个 Agent）
const AGENTS: EmployeeMeta[] = [
  { id: "orchestrator_agent", name: "总控调度 Agent", kind: "agent", role: "唯一入口", sub: "内置 Agent" },
  { id: "skill_agent", name: "技能调度 Agent", kind: "agent", role: "技能匹配", sub: "内置 Agent" },
  { id: "guardian_agent", name: "系统守护者", kind: "agent", role: "熔断", sub: "内置 Agent" },
  { id: "healer_agent", name: "自举修复专家", kind: "agent", role: "自愈", sub: "内置 Agent" },
  { id: "memory_agent", name: "记忆管理 Agent", kind: "agent", role: "长期记忆", sub: "内置 Agent" },
  { id: "web_ai_manager_agent", name: "网页监工 Agent", kind: "agent", role: "网页完整性", sub: "内置 Agent" },
];
const PLUGINS: EmployeeMeta[] = [
  { id: "provider-web-rpa", name: "网页白嫖通道", kind: "plugin", role: "RPA", sub: "provider" },
];

// mock 动态 import 的总控（runEmployeeCommand 未命中分支会回退 dispatch）
vi.mock("../src/stores/orchestrator", () => ({
  useOrchestratorStore: () => ({ dispatch: vi.fn(async () => true) }),
}));
// mock invoke：employee store 仅用到 errMsg
vi.mock("../src/api/invoke", () => ({
  api: { getPlugins: vi.fn(async () => []) },
  errMsg: (e: unknown) => String(e),
}));

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe("nameAlias（中文名别名：@技能调度 这类简称）", () => {
  it("去掉「 Agent」后缀得到简称", () => {
    expect(nameAlias("技能调度 Agent")).toBe("技能调度");
    expect(nameAlias("总控调度 Agent")).toBe("总控调度");
    expect(nameAlias("网页监工 Agent")).toBe("网页监工");
  });
  it("去掉「专家」后缀", () => {
    expect(nameAlias("自举修复专家")).toBe("自举修复");
  });
  it("无后缀原名原样返回", () => {
    expect(nameAlias("系统守护者")).toBe("系统守护者");
  });
});

describe("matchMention（语法解析）", () => {
  it("命中 @中文名 + 剩余指令", () => {
    expect(matchMention("@技能调度 帮我做一个深色大屏")).toEqual({ token: "技能调度", rest: "帮我做一个深色大屏" });
  });
  it("命中 @id（下划线）", () => {
    expect(matchMention("@skill_agent 写个工具")).toEqual({ token: "skill_agent", rest: "写个工具" });
  });
  it("@ 后无空格 / rest 为空串", () => {
    expect(matchMention("@orchestrator_agent")).toEqual({ token: "orchestrator_agent", rest: "" });
  });
  it("不以 @ 开头不命中", () => {
    expect(matchMention("帮我做个东西")).toEqual({ token: null, rest: "" });
    expect(matchMention("")).toEqual({ token: null, rest: "" });
  });
});

describe("resolveMention + parseEmployeeMention（P0 §7.2 契约）", () => {
  const all = [...AGENTS, ...PLUGINS];

  it("中文名别名 → 规范 id（验收用例：@技能调度 → skill_agent）", () => {
    expect(parseEmployeeMention("@技能调度 帮我做一个深色大屏", all)).toEqual({
      employeeId: "skill_agent",
      rest: "帮我做一个深色大屏",
    });
  });
  it("id 精确命中", () => {
    expect(parseEmployeeMention("@skill_agent 写工具", all).employeeId).toBe("skill_agent");
  });
  it("中文全名（带 Agent 后缀）也命中", () => {
    expect(parseEmployeeMention("@技能调度 Agent 写工具", all).employeeId).toBe("skill_agent");
  });
  it("未命中 → { employeeId: null, rest: null }（@not_found）", () => {
    expect(parseEmployeeMention("@unknown_employee 任意", all)).toEqual({ employeeId: null, rest: null });
  });
  it("插件员工可命中", () => {
    expect(parseEmployeeMention("@provider-web-rpa 你好", all).employeeId).toBe("provider-web-rpa");
  });
  it("resolveMention 大小写不敏感", () => {
    expect(resolveMention("Skill_Agent", all)?.id).toBe("skill_agent");
  });
});

describe("activeMentionToken + mentionCandidates（@ 菜单）", () => {
  const all = [...AGENTS, ...PLUGINS];

  it("@ 开头且无空格 → 返回前缀", () => {
    expect(activeMentionToken("@技能")).toBe("技能");
    expect(activeMentionToken("@skill")).toBe("skill");
  });
  it("@ 后有空格（已输完 token）→ null（关闭候选）", () => {
    expect(activeMentionToken("@技能调度 ")).toBeNull();
  });
  it("邮箱里的 @ 不触发", () => {
    expect(activeMentionToken("a@b.com")).toBeNull();
  });
  it("空输入 / 无 @ → null", () => {
    expect(activeMentionToken("")).toBeNull();
    expect(activeMentionToken("帮我做看板")).toBeNull();
  });
  it("前缀过滤候选（模糊匹配 id/名/别名）", () => {
    const list = mentionCandidates("@技能", all);
    expect(list.map((e) => e.id)).toContain("skill_agent");
  });
  it("空 @ 按层级给名单：总控在前，专家能进首屏（V8.3 P1.1 修正）", () => {
    const withLayer: EmployeeMeta[] = [
      { ...AGENTS[0], layer: "L0" },
      { ...AGENTS[1], layer: "L1" },
      { id: "expert_env", name: "环境专家", kind: "expert", role: "工具链", layer: "L2" },
      { ...PLUGINS[0], layer: "L4" },
    ];
    const list = mentionCandidates("@", withLayer);
    expect(list.map((e) => e.layer)).toEqual(["L0", "L1", "L2", "L4"]);
    // 原来 limit=8 且按注册顺序截断，专家永远挤不进首屏
    expect(list.length).toBe(4);
    expect(mentionCandidates("@", withLayer, 2).length).toBe(2);
  });
  it("有前缀时前缀命中的候选排在最前", () => {
    const list = mentionCandidates("@技能", all);
    expect(list.length).toBeGreaterThan(0);
    expect(list[0].id).toBe("skill_agent");
  });
});

describe("highlightMentions（@ 高亮分段）", () => {
  const all = [...AGENTS, ...PLUGINS];

  it("命中 @中文名 → 切段", () => {
    const segs = highlightMentions("@技能调度 帮我做看板", all);
    expect(segs.some((s) => s.mention && s.text === "@技能调度")).toBe(true);
    expect(segs.some((s) => !s.mention && s.text.includes("帮我做看板"))).toBe(true);
  });
  it("无提及 → 单段普通", () => {
    const segs = highlightMentions("随便一句话", all);
    expect(segs).toEqual([{ text: "随便一句话", mention: false }]);
  });
});

describe("useEmployeeStore.runEmployeeCommand（P2 路由入口）", () => {
  it("@ 未命中 → @not_found 友好提示 + 回退总控 dispatch + 返回 true", async () => {
    const store = useEmployeeStore();
    // 预置已加载员工，避免走网络 fetch
    store.loaded = true;
    store.agents = [...AGENTS];
    store.plugins = [];
    const chat = useChatStore();

    const handled = await store.runEmployeeCommand("@nobody 测试指令");

    expect(handled).toBe(true);
    expect(chat.bubbles.some((b) => b.role === "status" && b.text.includes("未找到员工「nobody」"))).toBe(true);
  });

  it("非 @ 开头 → 返回 false（不接管）", async () => {
    const store = useEmployeeStore();
    store.loaded = true;
    const handled = await store.runEmployeeCommand("帮我做看板");
    expect(handled).toBe(false);
  });
});
