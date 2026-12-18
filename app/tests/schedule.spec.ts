// 用户级主动执行 store 测试：授权门 + 串行队列 + 状态诚实 + 无人值守安全边界。
//   - setGlobal / setAutostart 开启必须经 security.request 确认；取消不需要
//   - prompt 任务「已派发」不得写成「已成功」（dispatch=true 只代表总控接管）
//   - 总控忙要排队重试，不能把「忙」当失败、更不能丢任务
//   - 无人值守 tool 任务只放行只读工具；入参非法绝不静默降级成 {}
import { describe, expect, it, vi, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";

const setGlobalMock = vi.hoisted(() => vi.fn());
const noteMock = vi.hoisted(() => vi.fn());
const securityRequestMock = vi.hoisted(() => vi.fn());
const dispatchMock = vi.hoisted(() => vi.fn());
const autostartSetMock = vi.hoisted(() => vi.fn());
const setEnabledMock = vi.hoisted(() => vi.fn());
const executeToolMock = vi.hoisted(() => vi.fn());
const riskOfToolMock = vi.hoisted(() => vi.fn());
const orchState = vi.hoisted(() => ({ dispatchReject: "" }));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    scheduleState: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleSetGlobal: setGlobalMock,
    scheduleNote: noteMock,
    scheduleSaveTask: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleDeleteTask: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleSetEnabled: setEnabledMock,
    scheduleTrigger: vi.fn().mockResolvedValue(undefined),
    scheduleFrontendReady: vi.fn().mockResolvedValue(undefined),
    schedulePendingTake: vi.fn().mockResolvedValue([]),
    scheduleAutostartGet: vi
      .fn()
      .mockResolvedValue({ supported: true, enabled: false, command: "", exePath: "x.exe", stale: false }),
    scheduleAutostartSet: autostartSetMock,
  },
}));
vi.mock("../src/api/events", () => ({
  onAgentScheduleFire: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../src/stores/security", () => ({
  useSecurityStore: () => ({ request: securityRequestMock }),
}));
vi.mock("../src/stores/log", () => ({
  useLogStore: () => ({ push: vi.fn() }),
}));
vi.mock("../src/stores/toast", () => ({
  useToastStore: () => ({ push: vi.fn() }),
}));
vi.mock("../src/stores/orchestrator", () => ({
  useOrchestratorStore: () => ({
    dispatch: dispatchMock,
    get dispatchReject() {
      return orchState.dispatchReject;
    },
  }),
}));
// 只给最小导出，避免把整条工具链（以及真实前端依赖）拖进单测
vi.mock("../src/stores/toolRegistry", () => ({
  riskOfTool: riskOfToolMock,
  executeTool: executeToolMock,
}));

import { useScheduleStore, parseToolArgs, missedNoteOf, markReplay, replayGuardOf } from "../src/stores/schedule";

describe("schedule store（用户级主动执行）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setGlobalMock.mockReset().mockResolvedValue(true);
    noteMock.mockReset().mockResolvedValue(undefined);
    dispatchMock.mockReset().mockResolvedValue(true);
    securityRequestMock.mockReset();
    orchState.dispatchReject = "";
    executeToolMock.mockReset();
    riskOfToolMock.mockReset().mockReturnValue("low");
  });

  // ---------- 授权门 ----------

  it("setGlobal(true) 未经确认 → 不开启，不调后端", async () => {
    securityRequestMock.mockResolvedValue(false);
    const s = useScheduleStore();
    expect(await s.setGlobal(true)).toBe(false);
    expect(setGlobalMock).not.toHaveBeenCalled();
    expect(s.enabledGlobal).toBe(false);
  });

  it("setGlobal(true) 用户确认 → 开启并调后端", async () => {
    securityRequestMock.mockResolvedValue(true);
    const s = useScheduleStore();
    expect(await s.setGlobal(true)).toBe(true);
    expect(setGlobalMock).toHaveBeenCalledWith(true);
    expect(s.enabledGlobal).toBe(true);
  });

  it("setGlobal(false) 无需确认，直接关闭", async () => {
    const s = useScheduleStore();
    expect(await s.setGlobal(false)).toBe(true);
    expect(setGlobalMock).toHaveBeenCalledWith(false);
    expect(securityRequestMock).not.toHaveBeenCalled();
  });

  it("setAutostart(true) 未经确认 → 不登记", async () => {
    securityRequestMock.mockResolvedValue(false);
    const s = useScheduleStore();
    expect(await s.setAutostart(true)).toBe(false);
    expect(autostartSetMock).not.toHaveBeenCalled();
  });

  it("setAutostart(true) 确认 → 登记；stale 时提示指向旧路径", async () => {
    securityRequestMock.mockResolvedValue(true);
    autostartSetMock.mockResolvedValue({
      supported: true,
      enabled: true,
      command: '"x.exe" --autostart',
      exePath: "x.exe",
      stale: true,
    });
    const s = useScheduleStore();
    expect(await s.setAutostart(true)).toBe(true);
    expect(autostartSetMock).toHaveBeenCalledWith(true);
    expect(s.autostart.stale).toBe(true);
  });

  it("setAutostart(false) 无需确认，直接撤销", async () => {
    autostartSetMock.mockResolvedValue({
      supported: true,
      enabled: false,
      command: "",
      exePath: "x.exe",
      stale: false,
    });
    const s = useScheduleStore();
    expect(await s.setAutostart(false)).toBe(false);
    expect(securityRequestMock).not.toHaveBeenCalled();
    expect(autostartSetMock).toHaveBeenCalledWith(false);
  });

  // ---------- prompt 任务：状态必须诚实 ----------

  it("prompt 触发成功派发 → 写 dispatched，不能冒充「上次成功」", async () => {
    const s = useScheduleStore();
    await s.handleFire({
      runId: "r1",
      id: "t1",
      name: "健康检查",
      prompt: "检查编译",
      target: "",
    });
    expect(dispatchMock).toHaveBeenCalledWith("检查编译");
    expect(noteMock).toHaveBeenCalledWith(
      "t1",
      true,
      expect.stringContaining("已派发"),
      "r1",
      "dispatched",
    );
    expect(s.fireLog.length).toBe(1);
  });

  it("total target 非空 → 作为点名前置到指令开头（不再被静默丢弃）", async () => {
    const s = useScheduleStore();
    await s.handleFire({ id: "t9", name: "点名", prompt: "出周报", target: "@专家" });
    expect(dispatchMock).toHaveBeenCalledWith("@专家 出周报");
  });

  it("总控忙 → 排队重试（不记失败、不丢任务）", async () => {
    vi.useFakeTimers();
    try {
      orchState.dispatchReject = "busy";
      dispatchMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const s = useScheduleStore();
      const p = s.handleFire({ id: "tb", name: "排队", prompt: "跑测试", target: "" });
      // 第一次：忙 → 进入退避等待
      await vi.advanceTimersByTimeAsync(0);
      expect(noteMock).not.toHaveBeenCalled();
      // 总控空出来后重试 → 成功派发
      orchState.dispatchReject = "";
      await vi.advanceTimersByTimeAsync(5000);
      await p;
      expect(dispatchMock).toHaveBeenCalledTimes(2);
      expect(noteMock).toHaveBeenCalledWith(
        "tb",
        true,
        expect.stringContaining("已派发"),
        undefined,
        "dispatched",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("补跑触发 → 文案用「距上次调度心跳」，不伪装准点", async () => {
    const s = useScheduleStore();
    await s.handleFire({
      id: "t3",
      name: "日报",
      prompt: "生成日报",
      target: "",
      missed: true,
      gapSecs: 7200,
    });
    expect(dispatchMock).toHaveBeenCalledWith("生成日报");
    expect(missedNoteOf(true, 7200)).toContain("距上次调度心跳约 120 分钟");
    expect(missedNoteOf(false, 7200)).toBe("");
  });

  it("同一 runId 重复送达（事件 + 待执行队列）→ 只执行一次", async () => {
    const s = useScheduleStore();
    const fire = { runId: "dup-1", id: "t4", name: "去重", prompt: "只跑一次", target: "" };
    await s.handleFire(fire);
    await s.handleFire(fire);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  // ---------- 重放补发（at-least-once）----------

  it("待执行队列拉回的条目一律标为重放（markReplay 不改原数组）", () => {
    const src = [{ runId: "r1", id: "t1", name: "n", prompt: "p", target: "" }];
    const marked = markReplay(src);
    expect(marked[0].replay).toBe(true);
    expect(src[0].replay).toBeUndefined();
  });

  it("重放 prompt 任务 → 指令前置防重复守卫，不重复做副作用", async () => {
    const s = useScheduleStore();
    await s.handleFire({
      runId: "rp-1",
      id: "tr",
      name: "日报",
      prompt: "生成并发送日报",
      target: "",
      replay: true,
    });
    const sent = dispatchMock.mock.calls[0][0] as string;
    expect(sent).toContain("【重放保护】");
    expect(sent.endsWith("生成并发送日报")).toBe(true);
    expect(noteMock).toHaveBeenCalledWith("tr", true, expect.any(String), "rp-1", "dispatched");
  });

  it("重放守卫只对 prompt 生效；tool 任务只读天然幂等，不加前缀", () => {
    expect(replayGuardOf(true, "prompt")).toContain("【重放保护】");
    expect(replayGuardOf(true, "tool")).toBe("");
    expect(replayGuardOf(true, undefined)).toContain("【重放保护】");
    expect(replayGuardOf(false, "prompt")).toBe("");
    expect(replayGuardOf(undefined, "prompt")).toBe("");
  });

  it("重放 tool 任务仍然只放行只读工具（高危拒绝不被重放绕过）", async () => {
    riskOfToolMock.mockReturnValue("high");
    const s = useScheduleStore();
    await s.handleFire({
      runId: "rp-2",
      id: "tr2",
      name: "重放写盘",
      prompt: "",
      target: "",
      runType: "tool",
      toolName: "git_commit",
      toolInput: "{}",
      replay: true,
    });
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(noteMock).toHaveBeenCalledWith(
      "tr2",
      false,
      expect.stringContaining("禁止调用高危工具"),
      "rp-2",
      "error",
    );
  });

  // ---------- tool 任务：无人值守安全边界 ----------

  it("高危工具 → 直接拒绝，绝不调用 executeTool", async () => {
    riskOfToolMock.mockReturnValue("high");
    const s = useScheduleStore();
    await s.handleFire({
      id: "t5",
      name: "删库",
      prompt: "",
      target: "",
      runType: "tool",
      toolName: "delete_entry",
      toolInput: "",
    });
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(noteMock).toHaveBeenCalledWith(
      "t5",
      false,
      expect.stringContaining("禁止调用高危工具"),
      undefined,
      "error",
    );
  });

  it("中危工具同样拒绝（无人值守无法人工确认）", async () => {
    riskOfToolMock.mockReturnValue("medium");
    const s = useScheduleStore();
    await s.handleFire({
      id: "t6",
      name: "写盘",
      prompt: "",
      target: "",
      runType: "tool",
      toolName: "write_file",
      toolInput: "",
    });
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(noteMock).toHaveBeenCalledWith(
      "t6",
      false,
      expect.stringContaining("禁止调用中危工具"),
      undefined,
      "error",
    );
  });

  it("入参不是合法 JSON → 拒绝执行，不静默当成 {}", async () => {
    const s = useScheduleStore();
    await s.handleFire({
      id: "t7",
      name: "坏参数",
      prompt: "",
      target: "",
      runType: "tool",
      toolName: "list_dir",
      toolInput: "{bad json}",
    });
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(noteMock).toHaveBeenCalledWith(
      "t7",
      false,
      expect.stringContaining("不是合法 JSON 对象"),
      undefined,
      "error",
    );
  });

  it("只读工具 + 合法入参 → 正常执行并回写 ok", async () => {
    executeToolMock.mockResolvedValue({ ok: true, elapsedMs: 12 });
    const s = useScheduleStore();
    await s.handleFire({
      id: "t8",
      name: "列目录",
      prompt: "",
      target: "",
      runType: "tool",
      toolName: "list_dir",
      toolInput: '{"dir":"src"}',
    });
    expect(executeToolMock).toHaveBeenCalledWith(
      { name: "list_dir", args: { dir: "src" } },
      {},
    );
    expect(noteMock).toHaveBeenCalledWith("t8", true, expect.stringContaining("完成"), undefined, "ok");
  });

  // ---------- 纯函数 ----------

  it("parseToolArgs 只接受普通对象", () => {
    expect(parseToolArgs("")).toEqual({ ok: true, args: {} });
    expect(parseToolArgs(' {"a":1} ')).toEqual({ ok: true, args: { a: 1 } });
    expect(parseToolArgs("{bad}").ok).toBe(false);
    expect(parseToolArgs("[1,2]").ok).toBe(false);
    expect(parseToolArgs("null").ok).toBe(false);
    expect(parseToolArgs('"str"').ok).toBe(false);
  });

  it("toggle 只调 set_enabled（不整对象保存，避免覆盖运行统计）", async () => {
    setEnabledMock.mockResolvedValue({ enabledGlobal: false, tasks: [] });
    const s = useScheduleStore();
    await s.toggle({
      id: "t1",
      name: "x",
      schedule: "every:1h",
      prompt: "p",
      target: "",
      runType: "prompt",
      toolName: "",
      toolInput: "",
      enabled: true,
      lastRunAt: 0,
      lastStatus: "",
      runCount: 0,
      missedCount: 0,
    });
    expect(setEnabledMock).toHaveBeenCalledWith("t1", false);
  });
});
