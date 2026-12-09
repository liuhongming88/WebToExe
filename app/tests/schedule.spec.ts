// 用户级主动执行 store 测试：显式授权门 + fire 处理语义。
//   - setGlobal(true) 必须经 security.request 确认；取消则不开、不调后端
//   - setGlobal(false) 不需要确认，直接关
//   - handleFire 调总控派发 + 回写 note（主动推送闭环）
import { describe, expect, it, vi, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";

const setGlobalMock = vi.hoisted(() => vi.fn());
const noteMock = vi.hoisted(() => vi.fn());
const securityRequestMock = vi.hoisted(() => vi.fn());
const dispatchMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    scheduleState: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleSetGlobal: setGlobalMock,
    scheduleNote: noteMock,
    scheduleSaveTask: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleDeleteTask: vi.fn().mockResolvedValue({ enabledGlobal: false, tasks: [] }),
    scheduleTrigger: vi.fn().mockResolvedValue(undefined),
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
  useOrchestratorStore: () => ({ dispatch: dispatchMock }),
}));

import { useScheduleStore } from "../src/stores/schedule";

describe("schedule store（用户级主动执行：授权门 + 主动推送）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setGlobalMock.mockReset().mockResolvedValue(true);
    noteMock.mockReset().mockResolvedValue(undefined);
    dispatchMock.mockReset().mockResolvedValue(true);
    securityRequestMock.mockReset();
  });

  it("setGlobal(true) 未经确认 → 不开启，不调后端", async () => {
    securityRequestMock.mockResolvedValue(false);
    const s = useScheduleStore();
    const v = await s.setGlobal(true);
    expect(v).toBe(false);
    expect(setGlobalMock).not.toHaveBeenCalled();
    expect(s.enabledGlobal).toBe(false);
  });

  it("setGlobal(true) 用户确认 → 开启并调后端", async () => {
    securityRequestMock.mockResolvedValue(true);
    const s = useScheduleStore();
    const v = await s.setGlobal(true);
    expect(v).toBe(true);
    expect(setGlobalMock).toHaveBeenCalledWith(true);
    expect(s.enabledGlobal).toBe(true);
  });

  it("setGlobal(false) 无需确认，直接关闭", async () => {
    const s = useScheduleStore();
    const v = await s.setGlobal(false);
    expect(v).toBe(true);
    expect(setGlobalMock).toHaveBeenCalledWith(false);
    expect(securityRequestMock).not.toHaveBeenCalled();
  });

  it("handleFire 调总控派发 + 回写 note（成功）", async () => {
    const s = useScheduleStore();
    await s.handleFire({ id: "t1", name: "健康检查", prompt: "检查编译", target: "" });
    expect(dispatchMock).toHaveBeenCalledWith("检查编译");
    expect(noteMock).toHaveBeenCalledWith("t1", true, "已接管执行");
    expect(s.fireLog.length).toBe(1);
    expect(s.fireLog[0].ok).toBe(true);
  });

  it("handleFire 派发未接管（总控忙）→ 回写 note(false)", async () => {
    dispatchMock.mockResolvedValue(false);
    const s = useScheduleStore();
    await s.handleFire({ id: "t2", name: "忙", prompt: "x", target: "" });
    expect(noteMock).toHaveBeenCalledWith("t2", false, "总控忙/未接管（可能已有任务在跑）");
    expect(s.fireLog[0].ok).toBe(false);
  });
});
