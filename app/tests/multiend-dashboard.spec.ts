// @vitest-environment jsdom
// 多端总控大屏口径：端口 pid 实时透出、在线/忙/任务统计、轻量轮询不写日志。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const detectEnds = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    detectEnds: (...a: unknown[]) => detectEnds(...a),
    multiline: undefined,
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { useMultiEndStore } from "../src/stores/multiEnd";

function end(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    kind: "agent",
    source: "discover",
    found: true,
    processAlive: false,
    pid: null,
    exePath: null,
    cliCmd: null,
    cliVersion: null,
    providerRef: null,
    specialty: ["general"],
    note: null,
    ...over,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  detectEnds.mockReset();
  localStorage.clear();
});

describe("多端总控 · 实时统计", () => {
  it("进程 pid 透出并计入在线；轻量扫描不刷日志", async () => {
    detectEnds.mockResolvedValue({
      ok: true,
      ends: [
        end("opencode", { processAlive: true, pid: 111 }),
        end("trae", { processAlive: true, pid: 222 }),
        end("doubao", { processAlive: false, found: true }),
      ],
    });
    const st = useMultiEndStore();
    await st.discover(true, true);

    expect(detectEnds).toHaveBeenCalledWith(true);
    expect(st.ends.find((e) => e.id === "opencode")?.pid).toBe(111);
    expect(st.runtime.opencode?.pid).toBe(111);
    expect(st.stats.total).toBe(3);
    expect(st.stats.online).toBe(2);
    expect(st.stats.offline).toBe(1);
    expect(st.logs.length).toBe(0); // silent
  });

  it("任务完成/失败/待办进入大屏水位", async () => {
    detectEnds.mockResolvedValue({ ok: true, ends: [] });
    const st = useMultiEndStore();
    await st.discover(true, true);
    st.subtasks.push(
      { id: "a", title: "A", endId: "opencode", workdir: "", status: "done", output: "" },
      { id: "b", title: "B", endId: "trae", workdir: "", status: "failed", output: "" },
      { id: "c", title: "C", endId: null, workdir: "", status: "running", output: "" },
    );
    expect(st.stats.done).toBe(1);
    expect(st.stats.failed).toBe(1);
    expect(st.stats.pending).toBe(1);
  });
});
