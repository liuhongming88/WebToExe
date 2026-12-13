// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// jsdom 没有 Tauri IPC：mock 掉 event/core，store 实例化只用到纯 state/getter
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import { useRequirementStore } from "../src/stores/requirement";

/** 部署弹窗决策回调是模块级单槽（deploy.ts）：并发 askDeploy 时后一次会覆盖前一次，
 *  导致前一个 promise 永久悬挂（analyze 卡死、busy 不释放）。F5 修复要求在装新 resolver
 *  前先把旧回调以 "degrade" 兜底唤醒。 */
describe("askDeploy 单槽 resolver 兜底（F5 回归）", () => {
  it("并发 askDeploy → 旧 promise 以 degrade 兜底唤醒，不永久悬挂", async () => {
    setActivePinia(createPinia());
    const r = useRequirementStore();
    const check = { id: "opencv", name: "OpenCV" } as const;
    const p1 = r.askDeploy(check as never); // 第一次：装 resolver1
    const p2 = r.askDeploy(check as never); // 第二次：取走 resolver1 并 degrade 兜底，装 resolver2
    // p1 必须被兜底唤醒（否则测试超时/挂死），而不是被覆盖后永久悬挂
    await expect(p1).resolves.toBe("degrade");
    // p2 由弹窗回包正常唤醒
    r.answerDeploy("deploy");
    await expect(p2).resolves.toBe("deploy");
  });

  it("正常单次 askDeploy → answerDeploy 精确唤醒", async () => {
    setActivePinia(createPinia());
    const r = useRequirementStore();
    const p = r.askDeploy({ id: "ffmpeg", name: "FFmpeg" } as never);
    r.answerDeploy("degrade");
    await expect(p).resolves.toBe("degrade");
  });
});
