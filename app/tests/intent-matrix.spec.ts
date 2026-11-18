// 用户意图理解矩阵（如臂指使基线）
//
// 目的：用「用户真实会怎么说」的句子，标定三件事的现状——
//   ① classifyUserIntent 是否把话听对（该闲聊的别编译、该干的别反问）；
//   ② classifyTask 是否把活分对（普通代码 / 带 UI / 超纲）；
//   ③ @员工 名册里的每个别名是否真的解析得到一个具体员工。
// 这里断言的是「用户预期」，跑不过的就是平台没做到位的地方，逐条修。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { classifyUserIntent, isPureChatTurn } from "../src/stores/requirement";
import { classifyTask, MCP_INTENT_RE } from "../src/stores/orchestrator";
import { resolveMention, stationHandlesOwn, STATION_DUTY, type EmployeeMeta } from "../src/stores/employee";

const REGISTRY = resolve(__dirname, "../public/agent_registry.json");
const EXPERTS = resolve(__dirname, "../public/experts.json");

const registry = JSON.parse(readFileSync(REGISTRY, "utf8")) as {
  // 名册里 agents / experts 都是 id → 定义 的对象（不是数组）
  agents: Record<
    string,
    { id: string; name: string; layer?: string; dept?: string; aliases?: string[] }
  >;
};

const experts = JSON.parse(readFileSync(EXPERTS, "utf8")) as {
  experts: Record<string, { id: string; name: string; role?: string; aliases?: string[] }>;
};

/** 把名册转成员工清单（与 employee.loadEmployees 同口径：agent 带 aliases/layer/dept，expert 带 layer=L2） */
function roster(): EmployeeMeta[] {
  const agents: EmployeeMeta[] = Object.values(registry.agents).map((a) => ({
    id: a.id,
    name: a.name,
    kind: "agent",
    sub: a.dept || "总控",
    role: "",
    layer: a.layer ?? "L1",
    dept: a.dept,
    aliases: a.aliases ?? [],
  }));
  const exps: EmployeeMeta[] = Object.values(experts.experts).map((e) => ({
    id: e.id,
    name: e.name,
    kind: "expert",
    sub: "专家池",
    role: e.role ?? "",
    layer: "L2",
    aliases: e.aliases ?? [],
  }));
  return [...agents, ...exps];
}

describe("意图判定：该闲聊的不能进编译流水线", () => {
  const chatOnly = [
    "你好",
    "在吗",
    "你是谁",
    "谢谢，辛苦了",
    "这个平台为什么用 Tauri 而不是 Electron，我想听你讲讲设计取舍",
    "刚才那次编译超时，是网络问题还是网关问题？",
    // 只说属性、不含改动动作 → 是评论，不该动手改代码
    "这个配色搭配不太好看，你觉得呢",
    "深色主题和浅色主题哪个更护眼",
  ];
  for (const t of chatOnly) {
    it(`闲聊/讨论 → CHAT：${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe("CHAT");
    });
  }
});

describe("意图判定：要干活的不能被当成聊天", () => {
  const cases: Array<[string, string]> = [
    ["帮我写一个 C++ 控制台贪吃蛇并编译", "CREATE"],
    ["给我做一个数据大屏看板", "CREATE"],
    ["写个 Python 脚本，把目录里的图片批量改名", "CREATE"],
    ["做一个个人博客首页，深色配色", "CREATE"],
    ["把首页改成深色主题", "MODIFY"],
    ["给这个按钮加个圆角", "MODIFY"],
    ["修复一下刚才的编译报错", "MODIFY"],
  ];
  for (const [t, want] of cases) {
    it(`${want} ← ${t.slice(0, 20)}`, () => {
      expect(classifyUserIntent(t)).toBe(want);
    });
  }
});

describe("意图判定：给了本地文件 + 编译 = BUILD（铁律）", () => {
  it("拖入 dashboard.html 并说编译它", () => {
    expect(classifyUserIntent("D:\\work\\dashboard.html 编译它")).toBe("BUILD");
  });
  it("纯口语「重新打包一次」", () => {
    expect(classifyUserIntent("重新打包一次")).toBe("BUILD");
  });
});

describe("任务分级：普通代码 / 带 UI / 超纲", () => {
  const cases: Array<[string, "code" | "ui" | "heavy"]> = [
    ["写个 C++ 控制台贪吃蛇", "code"],
    ["生成一个数据大屏看板", "ui"],
    ["做一个录音转写工具", "heavy"],
    ["用 ffmpeg 批量转码视频", "heavy"],
  ];
  for (const [t, want] of cases) {
    it(`${want} ← ${t}`, () => {
      expect(classifyTask(t)).toBe(want);
    });
  }
});

describe("纯聊天回合拦截（防粘贴技术文本误触发编译）", () => {
  it("长段技术讨论 → 只对话", () => {
    const longText =
      "我最近在研究多智能体协作的调度问题。" +
      "现在的做法是把每个 agent 都当成独立进程，通过消息总线通信，但发现上下文同步成本很高。" +
      "另一种思路是共享黑板（blackboard），让 agent 读写同一份状态，代价是要处理并发冲突。" +
      "我还对比了几种调度器的实现，包括基于优先级的队列和基于资源配额的准入控制。" +
      "整体感觉资源配额更难，因为要预估每个任务的内存和 CPU 峰值。";
    expect(isPureChatTurn(longText)).toBe(true);
  });
  it("寒暄 → 只对话", () => {
    expect(isPureChatTurn("你好")).toBe(true);
  });
  it("明确的开发指令 → 不能拦成聊天", () => {
    expect(isPureChatTurn("帮我写一个 C++ 控制台贪吃蛇并编译")).toBe(false);
  });
});

describe("代码图谱意图（平台自装自跑，不交网页 AI）", () => {
  const hits = [
    "用 codegraph 分析一下当前项目的代码结构",
    "把项目里最核心的依赖关系用图谱找出来",
    "分析这个项目里的调用关系",
  ];
  for (const t of hits) {
    it(`命中：${t.slice(0, 20)}`, () => {
      expect(MCP_INTENT_RE.test(t)).toBe(true);
    });
  }
  it("普通需求不误命中", () => {
    expect(MCP_INTENT_RE.test("帮我写个贪吃蛇")).toBe(false);
  });
});

describe("@员工：名册里每个别名都要解析到一个具体员工", () => {
  const all = roster();
  const unresolved: string[] = [];
  for (const e of all) {
    const keys = [e.id, e.name, ...(e.aliases ?? [])];
    for (const k of keys) {
      if (resolveMention(k, all)?.id !== e.id) unresolved.push(`${k} → ${resolveMention(k, all)?.id ?? "null"}`);
    }
  }
  it("无解析失败项", () => {
    expect(unresolved).toEqual([]);
  });

  const mustResolve: Array<[string, string]> = [
    ["总控", "orchestrator_agent"],
    ["主脑", "orchestrator_agent"],
    ["需求", "requirement_analyst"],
    ["质检", "reviewer_agent"],
    ["风控", "guardian_agent"],
    ["运维", "healer_agent"],
    ["记忆", "memory_agent"],
    ["值班", "watch_agent"],
    ["监工", "web_ai_manager_agent"],
    ["编译", "expert_compiler"],
    ["界面", "expert_ui"],
    ["环境", "expert_env"],
    ["插件", "expert_plugin"],
    ["安全审查", "expert_security"],
    ["需求澄清", "expert_requirements"],
  ];
  for (const [alias, id] of mustResolve) {
    it(`@${alias} → ${id}`, () => {
      expect(resolveMention(alias, all)?.id).toBe(id);
    });
  }
});

describe("@员工岗位化：指谁 = 谁干自己那一摊（不是换个称呼干同一件事）", () => {
  const agents = Object.values(registry.agents);

  it("名册里每个 agent 都有岗位职责描述", () => {
    const missing = agents.filter((a) => !STATION_DUTY[a.id]);
    expect(missing.map((a) => a.id)).toEqual([]);
  });

  it("只有总控与项目经理交回完整流水线，其余部门自办", () => {
    const dispatchIds = agents.filter((a) => !stationHandlesOwn(a.id)).map((a) => a.id).sort();
    expect(dispatchIds).toEqual(["executor_agent", "orchestrator_agent"]);
  });

  it("每个自办岗位的职责不与别的岗位重复（不得都是一个字面话）", () => {
    const duties = agents.filter((a) => stationHandlesOwn(a.id)).map((a) => STATION_DUTY[a.id]);
    expect(new Set(duties).size).toBe(duties.length);
    for (const d of duties) expect(d.length).toBeGreaterThan(6);
  });
});
