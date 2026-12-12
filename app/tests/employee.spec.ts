import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  nameAlias,
  matchMention,
  resolveMention,
  parseEmployeeMention,
  activeMentionToken,
  mentionCandidates,
  highlightMentions,
  mentionToken,
  mergeExpertDocs,
  planStructuredTaskAssignments,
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
  { id: "executor_agent", name: "项目经理", kind: "agent", role: "真实执行", aliases: ["执行"], permissions: { writeFiles: true } },
];
const PLUGINS: EmployeeMeta[] = [
  { id: "provider-web-rpa", name: "网页白嫖通道", kind: "plugin", role: "RPA", sub: "provider" },
];

const DISPATCH = vi.hoisted(() => vi.fn(async () => true));
// mock 动态 import 的总控（runEmployeeCommand 未命中分支会回退 dispatch）
vi.mock("../src/stores/orchestrator", () => ({
  useOrchestratorStore: () => ({ dispatch: DISPATCH }),
}));
// mock invoke：employee store 仅用到 errMsg
vi.mock("../src/api/invoke", () => ({
  api: { getPlugins: vi.fn(async () => []) },
  errMsg: (e: unknown) => String(e),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mentionToken（@ 菜单显示与插入共用）", () => {
  it("导入专家优先用可解析别名，普通专家回落 nameAlias", () => {
    expect(
      mentionToken({ id: "wb_a", name: "阿客实验室·市场部", aliases: ["阿客实验室市场部"] }),
    ).toBe("阿客实验室市场部");
    expect(mentionToken({ id: "wb_b", name: "数据洞察 报表分析 流程规范", aliases: ["数据洞察报表分析流程规范"] }))
      .toBe("数据洞察报表分析流程规范");
    expect(mentionToken({ id: "wb_c", name: "编程专家" })).toBe("编程");
  });

  it("非法别名（仍含空格/符号）不会被插入", () => {
    expect(mentionToken({ id: "x", name: "普通专家" })).toBe("普通");
    expect(mentionToken({ id: "x", name: "普通专家", aliases: ["带 空格"] })).toBe("普通");
  });
});

describe("loadEmployees 合并导入专家", () => {
  it("运行时同时加载 experts.json 与 experts.ext.json，别名随清单进入 @ 路由", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("agent_registry.json")) {
          return { ok: true, json: async () => ({ version: "t", agents: {} }) };
        }
        if (url.includes("experts.ext.json")) {
          return {
            ok: true,
            json: async () => ({
              experts: {
                wb_x: {
                  id: "wb_x",
                  name: "测试导入专家",
                  role: "测试角色",
                  prompt: "测试人设",
                  tags: ["编程开发"],
                  aliases: ["测试导入"],
                },
              },
            }),
          };
        }
        if (url.includes("experts.json")) {
          return {
            ok: true,
            json: async () => ({
              experts: {
                a: { id: "a", name: "内置专家", role: "内置", prompt: "内置人设", tags: ["需求"] },
              },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    const store = useEmployeeStore();
    await store.loadEmployees();

    expect(store.experts.map((e) => e.id)).toEqual(["a", "wb_x"]);
    expect(store.expertPrompts.wb_x).toBe("测试人设");
    const ext = store.experts.find((e) => e.id === "wb_x")!;
    expect(ext.aliases).toEqual(["测试导入"]);
    expect(resolveMention("测试导入", store.all)?.id).toBe("wb_x");
  });
});

describe("loadEmployees 载入态与在途去重", () => {
  it("拉取期间 loading=true（面板弹「正在载入专家，请稍后！」），完成后复位；并发调用共用一次请求", async () => {
    let registryCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("agent_registry.json")) registryCalls++;
        // 模拟慢网络：名册拉取要等一拍，loading 态才有机会被面板看到
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, json: async () => ({ version: "t", agents: {}, experts: {} }) };
      }),
    );
    const store = useEmployeeStore();
    const p1 = store.loadEmployees();
    const p2 = store.loadEmployees(); // 在途去重：第二个调用方不再重复打请求
    expect(store.loading).toBe(true);
    await Promise.all([p1, p2]);
    expect(store.loading).toBe(false);
    expect(store.loaded).toBe(true);
    expect(registryCalls).toBe(1);
  });
});

describe("mergeExpertDocs（内置 + 导入专家）", () => {
  it("内置优先、导入追加，同 id / 同名去重，并带出垂类与别名", () => {
    const builtin = {
      experts: {
        a: { id: "a", name: "需求澄清专家", prompt: "内置人设", tags: ["需求"] },
      },
    };
    const ext = {
      experts: {
        a: { id: "a", name: "重复 id", prompt: "不应覆盖" },
        b: {
          id: "b",
          name: "编程专家",
          prompt: "导入人设",
          tags: ["编程开发", "重构"],
          aliases: ["编程专家Alias"],
        },
        c: { id: "c", name: "需求澄清专家", prompt: "同名不应重复" },
      },
    };
    const out = mergeExpertDocs([builtin, ext]);
    expect(out.experts.map((e) => e.id)).toEqual(["a", "b"]);
    expect(out.prompts.a).toBe("内置人设");
    expect(out.prompts.b).toBe("导入人设");
    const b = out.experts.find((e) => e.id === "b")!;
    expect(b.layer).toBe("L2");
    expect(b.dept).toBe("专家池 · 编程开发");
    expect(b.aliases).toEqual(["编程专家Alias"]);
  });
});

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

describe("结构化任务员工分派", () => {
  const employees: EmployeeMeta[] = [
    { id: "reviewer_agent", name: "质检部长", kind: "agent", aliases: ["质检"], outputs: ["review_verdict", "root_cause"], permissions: { writeFiles: false } },
    { id: "requirement_analyst", name: "需求分析师", kind: "agent", aliases: ["需求"], outputs: ["requirement_spec"], permissions: { writeFiles: false } },
    { id: "executor_agent", name: "项目经理", kind: "agent", aliases: ["执行"], outputs: ["sources", "artifact"], permissions: { writeFiles: true, execute: true } },
  ];
  const tasks = [
    { id: "analysis", title: "分析源码", goal: "形成有证据的审查结论", action: "analyze" },
    { id: "report", title: "生成报告", goal: "写入分析报告", action: "report", dependsOn: ["analysis"], outputs: ["report.md"] },
  ];

  it("按能力与 I/O 自动选择只读质检和写盘执行，并授予最小工具集", () => {
    const assignments = planStructuredTaskAssignments(tasks, "分析后生成报告", employees);
    expect(assignments.analysis).toMatchObject({
      owner: "reviewer_agent",
      ownerLocked: false,
      allowedTools: ["list_dir", "read_file", "grep", "probe_command", "finish"],
    });
    expect(assignments.report).toMatchObject({
      owner: "executor_agent",
      ownerLocked: false,
      allowedTools: ["list_dir", "read_file", "grep", "write_text", "finish"],
    });
  });

  it("显式 @执行 锁定全部步骤，不在步骤间改派", () => {
    const assignments = planStructuredTaskAssignments(tasks, "@执行 分析后生成报告", employees);
    expect(assignments.analysis).toMatchObject({ owner: "executor_agent", ownerLocked: true });
    expect(assignments.report).toMatchObject({ owner: "executor_agent", ownerLocked: true });
    expect(assignments.report.blockedReason).toBeUndefined();
  });

  it("显式 @质检 遇到写盘步骤时整张任务预先阻塞，绝不静默换成执行员工", () => {
    const assignments = planStructuredTaskAssignments(tasks, "@质检 分析后生成报告", employees);
    expect(assignments.analysis.owner).toBe("reviewer_agent");
    expect(assignments.report.owner).toBe("reviewer_agent");
    expect(assignments.analysis.ownerLocked).toBe(true);
    expect(assignments.report.ownerLocked).toBe(true);
    expect(assignments.analysis.allowedTools).toEqual([]);
    expect(assignments.report.allowedTools).toEqual([]);
    expect(assignments.report.blockedReason).toContain("不改派");
  });

  it("意图洞察员进链：domain=game 且游戏执行岗在场 → 产物步派给 game_executor", () => {
    const withGame = [
      ...employees,
      { id: "game_executor", name: "游戏执行员工", kind: "agent", aliases: ["游戏执行"], outputs: ["sources", "artifact"], permissions: { writeFiles: true, execute: true } },
    ];
    const gameTasks = [
      { id: "analysis", title: "理解游戏需求", goal: "形成需求 IR", action: "analyze" },
      { id: "game", title: "实现游戏", goal: "写可玩的迷宫", action: "create", dependsOn: ["analysis"], outputs: ["src/index.html"] },
    ];
    const assignments = planStructuredTaskAssignments(gameTasks, "做个3D迷宫游戏", withGame, "game");
    expect(assignments.game).toMatchObject({ owner: "game_executor", ownerLocked: false });
    expect(assignments.game.allowedTools).toContain("write_text");
  });

  it("意图洞察员进链：domain=data 且大屏岗在场 → 产物步派给 dashboard_executor", () => {
    const withDash = [
      ...employees,
      { id: "dashboard_executor", name: "大屏执行员工", kind: "agent", aliases: ["大屏执行"], outputs: ["sources", "artifact"], permissions: { writeFiles: true, execute: true } },
    ];
    const dashTasks = [
      { id: "dash", title: "生成大屏", goal: "写数据大屏 HTML", action: "create", outputs: ["src/index.html"] },
    ];
    const assignments = planStructuredTaskAssignments(dashTasks, "做个数据大屏看板", withDash, "data");
    expect(assignments.dash).toMatchObject({ owner: "dashboard_executor", ownerLocked: false });
  });

  it("意图洞察员进链：domain 对应执行岗不在场 → 回退 executor_agent 且不阻塞", () => {
    // 员工清单里没有 game_executor / dashboard_executor：领域岗缺位时自动回退项目经理。
    const gameTasks = [
      { id: "game", title: "实现游戏", goal: "写可玩的迷宫", action: "create", outputs: ["src/index.html"] },
    ];
    const assignments = planStructuredTaskAssignments(gameTasks, "做个3D迷宫游戏", employees, "game");
    expect(assignments.game).toMatchObject({ owner: "executor_agent", ownerLocked: false });
    expect(assignments.game.blockedReason).toBeUndefined();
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

  it("@执行 交回总控时保留负责人标签，供 TaskRun ownerLocked 直连", async () => {
    const store = useEmployeeStore();
    const executor = AGENTS.find((employee) => employee.id === "executor_agent")!;
    await store.routeEmployee(executor, "分析项目并生成报告");
    expect(DISPATCH).toHaveBeenCalledWith("@执行 分析项目并生成报告");
  });
});
