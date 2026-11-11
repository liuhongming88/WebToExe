// 模块四 · 深度 GUI 探针：runtime.probe 在 GUI 分支下如何根据像素判定 ok/blank/black/white
import { beforeEach, describe, expect, it, vi } from "vitest";

const PROBE_IMPL = vi.hoisted(() => vi.fn());

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    runExeProbe: (...args: unknown[]) => PROBE_IMPL(...args),
  },
}));

const LOG_PUSH = vi.hoisted(() => vi.fn());
vi.mock("../src/stores/log", () => ({
  useLogStore: () => ({ push: LOG_PUSH }),
}));

import { setActivePinia, createPinia } from "pinia";
import { useRuntimeStore } from "../src/stores/runtime";

const baseOk = {
  exitCode: null,
  timedOut: true,
  stdout: "",
  stderr: "",
  durationMs: 3000,
  interactive: false,
  inputSent: false,
  instantExit: false,
  pid: 4321,
};

beforeEach(() => {
  setActivePinia(createPinia());
  PROBE_IMPL.mockReset();
  LOG_PUSH.mockReset();
});

describe("runtime.probe · 深度 GUI 像素判定", () => {
  it("gui=true 时会把 deepProbe=true 传给后端", async () => {
    PROBE_IMPL.mockResolvedValue({ ...baseOk, pixels: { found: true, width: 800, height: 600, avgR: 120, avgG: 130, avgB: 140, stddev: 40, uniqueColors: 200, pureWhite: false, pureBlack: false, isBlank: false, sampleCount: 120000, candidateWindows: 1 } });
    const rt = useRuntimeStore();
    await rt.probe("dist/app.exe", 3000, "", true);
    // runExeProbe(path, timeoutMs, seq, gui, launcher)：空输入 → seq=undefined，launcher 缺省 false
    expect(PROBE_IMPL).toHaveBeenCalledWith("dist/app.exe", 3000, undefined, true, false);
  });

  it("非 GUI 不请求像素（deepProbe=false）", async () => {
    PROBE_IMPL.mockResolvedValue({ ...baseOk, timedOut: false, exitCode: 0, stdout: "hi\n" });
    const rt = useRuntimeStore();
    await rt.probe("dist/app.exe", 3000, "", false);
    expect(PROBE_IMPL.mock.calls[0][3]).toBe(false);
  });

  it("pixels 缺失（旧后端）→ 保留旧的「GUI 已启动」成功判定", async () => {
    PROBE_IMPL.mockResolvedValue({ ...baseOk });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(true);
    expect(r.reason).toBe("GUI 程序已启动（窗口运行中）");
    expect(LOG_PUSH.mock.calls.some((c) => String(c[1]).includes("深度探针未返回像素"))).toBe(true);
  });

  it("pixels.found=false → PROBE_BLANK 判失败", async () => {
    PROBE_IMPL.mockResolvedValue({
      ...baseOk,
      pixels: { found: false, width: 0, height: 0, avgR: 0, avgG: 0, avgB: 0, stddev: 0, uniqueColors: 0, pureWhite: false, pureBlack: false, isBlank: true, sampleCount: 0, candidateWindows: 0 },
    });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("PROBE_BLANK");
    expect(r.reason).toContain("未创建任何可见窗口");
  });

  it("pixels.pureWhite → PROBE_BLANK 判失败并提示 WM_PAINT", async () => {
    PROBE_IMPL.mockResolvedValue({
      ...baseOk,
      pixels: { found: true, width: 800, height: 600, avgR: 250, avgG: 250, avgB: 250, stddev: 1.0, uniqueColors: 1, pureWhite: true, pureBlack: false, isBlank: true, sampleCount: 120000, candidateWindows: 1 },
    });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("一片白");
    expect(r.reason).toContain("WM_PAINT");
  });

  it("pixels.pureBlack → PROBE_BLANK 判失败并提示绘制内容", async () => {
    PROBE_IMPL.mockResolvedValue({
      ...baseOk,
      pixels: { found: true, width: 800, height: 600, avgR: 3, avgG: 3, avgB: 3, stddev: 0.5, uniqueColors: 1, pureWhite: false, pureBlack: true, isBlank: true, sampleCount: 120000, candidateWindows: 1 },
    });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("一片黑");
  });

  it("pixels.isBlank（stddev 低但非黑白）→ 通用空白提示", async () => {
    PROBE_IMPL.mockResolvedValue({
      ...baseOk,
      pixels: { found: true, width: 400, height: 300, avgR: 128, avgG: 128, avgB: 128, stddev: 2.5, uniqueColors: 2, pureWhite: false, pureBlack: false, isBlank: true, sampleCount: 30000, candidateWindows: 1 },
    });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("颜色种类 2");
    expect(r.reason).toContain("纯色");
  });

  it("pixels 有内容 → 通过并附采样指标", async () => {
    PROBE_IMPL.mockResolvedValue({
      ...baseOk,
      pixels: { found: true, width: 1024, height: 768, avgR: 90, avgG: 110, avgB: 130, stddev: 42.1, uniqueColors: 850, pureWhite: false, pureBlack: false, isBlank: false, sampleCount: 196608, candidateWindows: 1 },
    });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", true);
    expect(r.ok).toBe(true);
    expect(r.reason).toContain("绘制内容");
    expect(r.pixels?.uniqueColors).toBe(850);
    expect(r.pid).toBe(4321);
  });

  it("非 GUI + 有 stdout + 超时 → 依旧走旧的「等待交互」分支，不受像素影响", async () => {
    PROBE_IMPL.mockResolvedValue({ ...baseOk, stdout: "请输入：" });
    const rt = useRuntimeStore();
    const r = await rt.probe("dist/app.exe", 3000, "", false);
    expect(r.ok).toBe(true);
    expect(r.reason).toContain("等待交互");
  });
});
