import { describe, it, expect } from "vitest";
import {
  classifyTaskRole,
  rolesForTask,
  toolsForRole,
  systemInjectionForRole,
  nextRoleOnFailure,
  nextRoleInPlan,
  buildOrchestrationResult,
} from "../src/utils/managerAgent";

describe("L6 · classifyTaskRole 判角色", () => {
  it("桌面操作信号 → os（最高优先级）", () => {
    expect(classifyTaskRole("打开记事本")).toBe("os");
    expect(classifyTaskRole("帮我点击屏幕上的保存按钮")).toBe("os");
    expect(classifyTaskRole("按 ctrl+shift+t 快捷键")).toBe("os");
  });

  it("装配评估信号 → research（优先级高于 ui/code）", () => {
    expect(classifyTaskRole("这个项目能不能接，要改哪几行")).toBe("research");
    expect(classifyTaskRole("评估一下这个方案可行性")).toBe("research");
    expect(classifyTaskRole("调研下这个依赖怎么升级")).toBe("research");
  });

  it("界面信号 → ui", () => {
    expect(classifyTaskRole("写一个贪吃蛇游戏")).toBe("ui");
    expect(classifyTaskRole("做一个登录页面")).toBe("ui");
    expect(classifyTaskRole("开发一个数据看板")).toBe("ui");
  });

  it("架构/方案信号 → architect（优先级高于 ui/code，避免被写成单文件 HTML）", () => {
    expect(classifyTaskRole("@Architect @harmonyos 设计一个插件系统")).toBe("architect");
    expect(classifyTaskRole("帮我出一版系统架构设计")).toBe("architect");
    expect(classifyTaskRole("做一下模块划分和接口设计")).toBe("architect");
  });

  it("代码信号 → code", () => {
    expect(classifyTaskRole("修复编译错误")).toBe("code");
    expect(classifyTaskRole("实现一个排序函数")).toBe("code");
    expect(classifyTaskRole("写一个 C++ 程序输出 hello")).toBe("code");
  });

  it("无执行信号 / 空 → chat", () => {
    expect(classifyTaskRole("你好")).toBe("chat");
    expect(classifyTaskRole("")).toBe("chat");
  });

  it("正则 miss 但有副脑意图兜底 → 纠正角色（wanwan 融合）", () => {
    expect(classifyTaskRole("帮我弄高级点", { intentHint: { uiType: "web" } })).toBe("ui");
    expect(classifyTaskRole("整个能用的东西", { intentHint: { uiType: "dashboard" } })).toBe("ui");
    expect(classifyTaskRole("搞个桌面小玩意", { intentHint: { uiType: "console" } })).toBe("code");
    expect(classifyTaskRole("帮我看下这个", { intentHint: { intentType: "analyze" } })).toBe("research");
  });

  it("闲聊信号/无兜底线索优先，正则命中不被兜底覆盖", () => {
    // 明确闲聊信号（你好）优先于副脑兜底，避免误纠正
    expect(classifyTaskRole("你好", { intentHint: { uiType: "web" } })).toBe("chat");
    // 正则已命中的，兜底不覆盖
    expect(classifyTaskRole("写一个游戏", { intentHint: { uiType: "console" } })).toBe("ui");
    // 无兜底线索 → 保持 chat（不误判）
    expect(classifyTaskRole("帮我弄高级点")).toBe("chat");
    expect(classifyTaskRole("帮我弄高级点", { intentHint: {} })).toBe("chat");
  });
});

describe("L6 · rolesForTask 多角色计划", () => {
  it("os 任务 = os 先 + code 兜底", () => {
    expect(rolesForTask("打开记事本")).toEqual(["os", "code"]);
  });
  it("research 任务 = research + code", () => {
    expect(rolesForTask("评估项目可行性")).toEqual(["research", "code"]);
  });
  it("ui 任务 = ui + research + code（先研究再写再兜底）", () => {
    expect(rolesForTask("写一个游戏")).toEqual(["ui", "research", "code"]);
  });
  it("code 任务 = code + research", () => {
    expect(rolesForTask("修复编译错误")).toEqual(["code", "research"]);
  });
  it("chat 任务 = 单角色 chat", () => {
    expect(rolesForTask("你好")).toEqual(["chat"]);
  });
});

describe("L6 · toolsForRole 角色工具集", () => {
  it("os 角色含 desktop 眼手工具", () => {
    const tools = toolsForRole("os");
    expect(tools).toContain("desktop_snapshot");
    expect(tools).toContain("desktop_act");
    expect(tools).toContain("open_app");
  });
  it("research 角色含取证工具、不含写码工具", () => {
    const tools = toolsForRole("research");
    expect(tools).toContain("read_file");
    expect(tools).toContain("grep");
    expect(tools).not.toContain("write_file");
    expect(tools).not.toContain("compile");
  });
  it("code 角色含写码/编译/收尾", () => {
    const tools = toolsForRole("code");
    expect(tools).toContain("write_file");
    expect(tools).toContain("compile");
    expect(tools).toContain("finish");
  });
  it("chat 角色不限制工具（空数组）", () => {
    expect(toolsForRole("chat")).toEqual([]);
  });
  it("architect 只读+方案：禁止 write_file / apply_patch / compile", () => {
    const tools = toolsForRole("architect");
    expect(tools).toContain("read_file");
    expect(tools).toContain("grep");
    expect(tools).not.toContain("write_file");
    expect(tools).not.toContain("apply_patch");
    expect(tools).not.toContain("compile");
  });
});

describe("L6 · architect 角色计划与交棒（不写死单文件 HTML）", () => {
  it("架构任务 = architect 先出方案 + code 落地", () => {
    expect(rolesForTask("帮我出一版系统架构设计")).toEqual(["architect", "code"]);
    expect(rolesForTask("@Architect @harmonyos 设计一个插件系统")).toEqual(["architect", "code"]);
  });
  it("architect 失败 → code 兜底（不空转第二轮设计）", () => {
    expect(nextRoleOnFailure("architect")).toBe("code");
  });
  it("ui 角色规范不再写死单文件 HTML / index.html", () => {
    const ui = systemInjectionForRole("ui");
    expect(ui).not.toContain("再落单文件 HTML");
    expect(ui).not.toContain("产出可预览的 index.html");
    expect(ui).toContain("技术栈");
  });
  it("architect 规范明确禁止落盘与编译", () => {
    const a = systemInjectionForRole("architect");
    expect(a).toContain("架构师");
    expect(a).toContain("严禁写文件");
    expect(a).toContain("严禁编译");
  });
});

describe("L6 · systemInjectionForRole 角色规范", () => {
  it("每个角色都有对应规范注入，且含角色名", () => {
    for (const role of ["os", "research", "architect", "ui", "code", "chat"] as const) {
      const block = systemInjectionForRole(role);
      expect(block.length).toBeGreaterThan(20);
      expect(block).toContain("角色");
    }
  });
  it("os 角色强调 Observe-Act-Verify 闭环", () => {
    expect(systemInjectionForRole("os")).toContain("Observe");
  });
  it("code 角色强调 compile 验证", () => {
    expect(systemInjectionForRole("code")).toContain("compile");
  });
});

describe("L6 · 失败换角色重试策略", () => {
  it("os/research/ui 失败 → code 兜底；code 失败 → research；chat 不变", () => {
    expect(nextRoleOnFailure("os")).toBe("code");
    expect(nextRoleOnFailure("research")).toBe("code");
    expect(nextRoleOnFailure("ui")).toBe("code");
    expect(nextRoleOnFailure("code")).toBe("research");
    expect(nextRoleOnFailure("chat")).toBe("chat");
  });
  it("沿计划推进：失败后取计划下一个角色，计划耗尽返回 null", () => {
    expect(nextRoleInPlan(["os", "code"], 0)).toBe("code");
    expect(nextRoleInPlan(["code", "research"], 1)).toBe(null);
    expect(nextRoleInPlan(["chat"], 0)).toBe(null);
  });
});

describe("L6 · buildOrchestrationResult 聚合", () => {
  it("任一角色成功 → 整体 ok，记录成功角色", () => {
    const r = buildOrchestrationResult([
      { role: "os", ok: false, note: "超时" },
      { role: "code", ok: true, note: "已编译" },
    ]);
    expect(r.ok).toBe(true);
    expect(r.role).toBe("code");
    expect(r.notes).toHaveLength(2);
  });
  it("全部失败 → 整体失败，role=null", () => {
    const r = buildOrchestrationResult([
      { role: "ui", ok: false, note: "x" },
      { role: "code", ok: false, note: "y" },
    ]);
    expect(r.ok).toBe(false);
    expect(r.role).toBe(null);
  });
});
