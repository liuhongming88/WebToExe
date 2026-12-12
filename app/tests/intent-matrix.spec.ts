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
import {
  analyzeIntent,
  classifyExecutionMode,
  classifyUserIntent,
  isPureChatTurn,
  resolveWebTarget,
} from "../src/stores/requirement";
import { classifyTask, MCP_INTENT_RE } from "../src/stores/orchestrator";
import { classifyIntent } from "../src/utils/intentClassifier";
import { resolveMention, stationHandlesOwn, STATION_DUTY, type EmployeeMeta } from "../src/stores/employee";
import { DESKTOP_OPERATE_TOOLS } from "../src/stores/devmodePure";

describe("DESKTOP_OPERATE_TOOLS 白名单（桌面闭环只给真实桌面操作工具）", () => {
  it("含核心桌面工具（open_app/desktop_*/software_find/list_user_dir/控制工具）", () => {
    for (const t of [
      "open_app",
      "desktop_act",
      "desktop_input",
      "desktop_snapshot",
      "desktop_pointer",
      "desktop_look",
      "desktop_find",
      "software_find",
      "list_user_dir",
      "move_file",
      "delete_entry",
      "finish",
      "ask_user",
      "load_tool",
    ]) {
      expect(DESKTOP_OPERATE_TOOLS).toContain(t);
    }
  });
  it("绝不含代码/脚本/联网工具（模型不得用它们绕开真实桌面操作）", () => {
    for (const t of [
      "write_text",
      "write_file",
      "shell_exec",
      "everything_search",
      "web_search",
      "read_file",
      "grep",
      "list_dir",
      "apply_patch",
      "compile",
    ]) {
      expect(DESKTOP_OPERATE_TOOLS).not.toContain(t);
    }
  });
});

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
    // 冒烟 A10（docs/V8.4.27-冒烟实测记录.md）：咨询句必须不判 create、不出码
    "有什么建议吗？",
    "有什么建议吗",
    "这个项目你有什么建议",
  ];
  for (const t of chatOnly) {
    it(`闲聊/讨论 → CHAT：${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe("CHAT");
    });
    // A10 的双保险：另一套意图判定器同样不得判 create
    it(`不判 create ← ${t.slice(0, 18)}`, () => {
      expect(classifyIntent(t).action).not.toBe("create");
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

  it("总控与执行岗（项目经理 + 领域执行岗）交回完整流水线，其余部门自办", () => {
    const dispatchIds = agents.filter((a) => !stationHandlesOwn(a.id)).map((a) => a.id).sort();
    // 领域执行岗（game_executor / dashboard_executor）按副脑 domain 分派到岗后走同一流水线
    expect(dispatchIds).toEqual([
      "dashboard_executor",
      "executor_agent",
      "game_executor",
      "orchestrator_agent",
    ]);
  });

  it("每个自办岗位的职责不与别的岗位重复（不得都是一个字面话）", () => {
    const duties = agents.filter((a) => stationHandlesOwn(a.id)).map((a) => STATION_DUTY[a.id]);
    expect(new Set(duties).size).toBe(duties.length);
    for (const d of duties) expect(d.length).toBeGreaterThan(6);
  });
});

// ============================================================================
// V8.5 意图理解回归矩阵（如臂指使 · 第二轮）
// ----------------------------------------------------------------------------
// 语料 = 用户真实会怎么说。专盯实测到的误判：
//   写作被当代码 / review 被当闲聊 / UI 增量被当闲聊 / 带路径的修改被当 BUILD /
//   C++ 正则失效 / Go 微服务识别不到 / 游戏网页误路由成数据大屏 / 网站回落 cpp_console /
//   守护进程被 L1 OS 硬拦 / 「点击屏幕」语序不识别。
// 这里断言的是「用户预期」，跑不过即平台没听明白。
// ============================================================================

/** 本机全量技能（analyzeIntent 需要知道「装没装」） */
const AVAILABLE = [
  "cpp_console",
  "cpp_gui",
  "cpp_qt",
  "python",
  "python_gui",
  "mobile_web",
  "bigdata_dashboard",
  "rust_web3",
  "go_backend",
  "embedded_c",
  "book_to_skill",
];

type Want = "CHAT" | "ANALYZE" | "CREATE" | "MODIFY" | "BUILD";

describe("意图分类矩阵 V8.5：该聊的聊 / 该写的写 / 该改的改 / 该编的编", () => {
  const chat: string[] = [
    "你好",
    "谢谢，辛苦了",
    "你是谁，能做什么",
    "这个平台为什么用 Tauri 而不是 Electron",
    "这个配色搭配不太好看，你觉得呢",
    "深色主题和浅色主题哪个更护眼",
    // 写作类 ≠ 写代码（上一轮被误判成 CREATE）
    "帮我写一份自我介绍",
    "帮我写个周报",
  ];
  for (const t of chat) {
    it(`CHAT ← ${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe<Want>("CHAT");
    });
  }

  const create: string[] = [
    "帮我写一个 C++ 控制台贪吃蛇并编译",
    "用 C++ 写个控制台程序",
    "用 cpp 写个 console 程序",
    "用 C# 写个桌面工具",
    "用 Qt 做一个带窗口的计算器",
    "用 Python 写个批量改名工具",
    "用 PyQt5 写个图片查看器",
    "做一个带窗口的记事本",
    "给我做一个数据大屏看板",
    "做一个个人博客首页，深色配色",
    "写个贪吃蛇小游戏",
    "生成一个 HTML 落地页",
    "写个 Go 微服务后端",
    "写个守护进程监控服务",
    "写个 STM32 固件",
  ];
  for (const t of create) {
    it(`CREATE ← ${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe<Want>("CREATE");
    });
  }

  const modify: string[] = [
    "把首页改成深色主题",
    "给这个按钮加个圆角",
    "给首页加一个搜索框",
    "把 D:\\work\\main.cpp 的循环改成 while",
    "修复一下刚才的编译报错",
    "优化一下启动速度",
    "重构一下这个模块",
  ];
  for (const t of modify) {
    it(`MODIFY ← ${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe<Want>("MODIFY");
    });
  }

  const build: string[] = [
    "重新打包一次",
    "D:\\work\\dashboard.html 编译它",
    "把当前项目重新编译一下",
    "构建一下",
  ];
  for (const t of build) {
    it(`BUILD ← ${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe<Want>("BUILD");
    });
  }

  const analyze: string[] = [
    "分析一下这段代码",
    "review 一下这段代码",
    "看看当前项目的结构",
    "检查下这个项目的依赖",
    "帮我分析下这个项目",
    // 真机 12-05：对象描述里的「实现」曾让 create 分支抢先命中，实际走的是只读分析
    "请分析当前项目结构，说明关键实现和可改进点",
  ];
  for (const t of analyze) {
    it(`ANALYZE ← ${t.slice(0, 18)}`, () => {
      expect(classifyUserIntent(t)).toBe<Want>("ANALYZE");
    });
  }

  it("句首是创建/实现时仍判 CREATE（分析优先只针对句首祈使）", () => {
    expect(classifyUserIntent("实现一个计算器")).toBe<Want>("CREATE");
    expect(classifyUserIntent("写个工具分析日志")).toBe<Want>("CREATE");
  });
});

describe("执行通道判定 V8.5：web / desktop / hybrid", () => {
  it("纯生成代码 → web", () => {
    expect(classifyExecutionMode("写个 HTML 贪吃蛇游戏")).toBe("web");
  });
  it("纯 OS 操作 → desktop", () => {
    expect(classifyExecutionMode("把记事本窗口最大化")).toBe("desktop");
  });
  it("代码 + OS 操作 → hybrid", () => {
    expect(classifyExecutionMode("写个脚本，打开 Chrome 并截屏")).toBe("hybrid");
  });
  it("守护进程是代码任务，不能被 L1 当成 OS 操作", () => {
    expect(classifyExecutionMode("写个守护进程")).toBe("web");
  });
  it("「点击屏幕上的按钮」反向语序也要认出是 OS 操作", () => {
    expect(classifyExecutionMode("点击屏幕上的登录按钮")).toBe("desktop");
  });
  // 副脑-first 权威化：大模型判 desktop 且高置信（≥70）→ 直接 desktop，即使正则漏判
  it("副脑判 desktop（高置信）覆盖正则漏判的桌面续话/语义句", () => {
    expect(
      classifyExecutionMode("已经运行在桌面上", {
        intent_type: "desktop",
        confidence: 88,
        source: "brain",
      }),
    ).toBe("desktop");
    expect(
      classifyExecutionMode("打开它", {
        intent_type: "desktop",
        confidence: 90,
        source: "brain",
      }),
    ).toBe("desktop");
  });
  it("副脑判 desktop 但低置信（<70）→ 不覆盖，交给正则（漏判则 web）", () => {
    expect(
      classifyExecutionMode("已经运行在桌面上", {
        intent_type: "desktop",
        confidence: 55,
        source: "brain",
      }),
    ).toBe("web");
  });
  it("副脑判 code/chat 不误判成 desktop（语义权威不越界）", () => {
    expect(
      classifyExecutionMode("写个数据大屏", {
        intent_type: "code",
        confidence: 92,
        source: "brain",
      }),
    ).toBe("web");
  });
  // 正则 A4c 兜底：点名「用 X 桌面软件做 Y」→ desktop；编程语言不误伤
  it("「用 cdr 排海报」点名桌面软件 → desktop（A4c 兜底）", () => {
    expect(classifyExecutionMode("用cdr排一个海报高125cm宽80cm，要显目接地气")).toBe("desktop");
    expect(classifyExecutionMode("用PS做张图")).toBe("desktop");
    expect(classifyExecutionMode("用CorelDRAW设计个海报")).toBe("desktop");
  });
  it("「用 python 写爬虫」编程语言 → web，不误伤 A4c", () => {
    expect(classifyExecutionMode("用python写个爬虫")).toBe("web");
    expect(classifyExecutionMode("用C++写个游戏")).toBe("web");
  });
  // 真机 bug 回归（V9.2）：用户要「做软件/工具并编译」，句子里顺带提到「桌面/双击/运行」
  // 时，不能被 A6「桌面快捷方式/图标」+ G「桌面」单独压成纯 desktop（→ 走桌面闭环
  // 「不写码、不编译」，表现为 AI 让人自己去搜桌面快捷方式）。必须仍带 code 意图。
  it("做软件/工具 + 提到桌面/双击 → 不能判成纯 desktop（应含 code）", () => {
    for (const t of [
      "做个软件，桌面上能双击运行",
      "帮我做一个可以在桌面运行的程序",
      "做个工具放到桌面上用",
      "生成一个视频下载工具并编译成exe",
    ]) {
      expect(classifyExecutionMode(t), t).not.toBe("desktop");
    }
    // A4c 真桌面需求不受影响：点名设计软件 + 排版/设计仍走 desktop
    expect(classifyExecutionMode("用PS做张图")).toBe("desktop");
    expect(classifyExecutionMode("用cdr排一个海报")).toBe("desktop");
  });
  // 真机问题（V9.2）：「搜索桌面软件」必须走桌面闭环（software_list 才可用），
  // 「现在可以操作桌面软件」这类授权句同理——不能被判成 CHAT 后让用户自己搜。
  it("搜索桌面软件 / 授权操作桌面 → desktop", () => {
    expect(classifyExecutionMode("搜索桌面软件")).toBe("desktop");
    expect(classifyExecutionMode("帮我找一下桌面上的软件")).toBe("desktop");
    expect(classifyExecutionMode("现在可以操作桌面软件")).toBe("desktop");
  });
});

type DispatchedMode = "web" | "developer" | "hybrid";

describe("统一意图分析 analyzeIntent V8.5：L1~L5 优先级瀑布", () => {
  // [需求, 期望通道, 期望技能, 期望层级前缀]
  const cases: Array<[string, DispatchedMode, string, string]> = [
    // L1 OS 硬拦
    ["打开记事本，把内容复制出来", "developer", "", "L1"],
    ["点击屏幕上的登录按钮", "developer", "", "L1"],
    ["帮我操作电脑，把 Chrome 关掉", "developer", "", "L1"],
    // L2 网页 AI 硬拦
    ["用千问帮我写个贪吃蛇", "web", "", "L2"],
    // L3 技术栈硬锁
    ["用 Qt 做一个 3D 旋转立方体", "web", "cpp_qt", "L3"],
    ["用 C++ 写个控制台贪吃蛇", "developer", "cpp_console", "L3"],
    ["用 C++ 写个带窗口的计算器", "developer", "cpp_gui", "L3"],
    ["用 C# 写个桌面工具", "developer", "cpp_gui", "L3"],
    ["用 Python 写个批量改名脚本", "developer", "python", "L3"],
    ["用 PyQt5 写个图片查看器", "developer", "python_gui", "L3"],
    // L4 领域语义
    ["写个守护进程监控服务", "developer", "cpp_console", "L4"],
    ["写个 Go 微服务后端，用 gin", "developer", "go_backend", "L4"],
    ["写个 STM32 的 LED 闪烁固件", "developer", "embedded_c", "L4"],
    ["写个 Solidity 智能合约", "developer", "rust_web3", "L4"],
    ["写个数据分析脚本，处理 CSV", "developer", "python", "L4"],
    // L4 知识技能：书籍/文档 → Agent Skill
    ["把这本书转成技能", "developer", "book_to_skill", "L4"],
    ["把这份 PDF 变成 Agent Skill", "developer", "book_to_skill", "L4"],
    // L4 交付形态
    ["做一个数据大屏看板", "web", "bigdata_dashboard", "L4"],
    ["帮我做个手机端的记账 App", "web", "mobile_web", "L4"],
    ["3D 迷宫游戏网页", "web", "mobile_web", "L4"],
    ["做一个个人博客首页，深色配色", "web", "mobile_web", "L4"],
    ["做一个公司官网，要有产品页", "web", "mobile_web", "L4"],
  ];
  for (const [t, mode, skill, layer] of cases) {
    it(`${layer} ${mode}/${skill || "—"} ← ${t}`, () => {
      const got = analyzeIntent(t, AVAILABLE);
      expect(got.mode).toBe(mode);
      expect(got.skill).toBe(skill);
      expect(got.layer.startsWith(layer)).toBe(true);
    });
  }

  it("混合任务（代码 + OS 操作）→ hybrid，并保留基础路由选出的代码技能", () => {
    const py = analyzeIntent("用 Python 写个脚本，打开 Chrome 并截屏保存", AVAILABLE);
    expect(py.mode).toBe("hybrid");
    expect(py.skill).toBe("python");

    const cpp = analyzeIntent("用 C++ 写个程序，自动点击屏幕上的按钮", AVAILABLE);
    expect(cpp.mode).toBe("hybrid");
    expect(cpp.skill).toBe("cpp_gui");
  });

  it("纯桌面操作仍是 developer（不被 hybrid 改写）", () => {
    const got = analyzeIntent("打开记事本并输入 hello", AVAILABLE);
    expect(got.mode).toBe("developer");
    expect(got.layer.startsWith("L1")).toBe(true);
  });

  it("空需求不猜，直接给 web 默认值", () => {
    const got = analyzeIntent("   ", AVAILABLE);
    expect(got.mode).toBe("web");
    expect(got.skill).toBe("");
    expect(got.layer).toBe("L0");
  });
});

describe("网页产物路由 resolveWebTarget V8.5：不被弱大屏信号带偏", () => {
  it("游戏网页优先 H5 套壳，不进数据大屏", () => {
    const got = resolveWebTarget("3D 迷宫游戏网页", AVAILABLE);
    expect(got?.target).toBe("mobile_web");
  });
  it("真·数据大屏仍然进桌面套壳", () => {
    const got = resolveWebTarget("做一个数据可视化大屏", AVAILABLE);
    expect(got?.target).toBe("bigdata_dashboard");
  });
  it("手机端需求进 APK 打包", () => {
    const got = resolveWebTarget("做一个安卓手机端的记账 App", AVAILABLE);
    expect(got?.target).toBe("mobile_web");
  });
  it("没有网页信号时不乱路由", () => {
    expect(resolveWebTarget("写个 C++ 控制台程序", AVAILABLE)).toBeNull();
  });
});
