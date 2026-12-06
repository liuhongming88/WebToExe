// @vitest-environment jsdom
// Git 写工具契约（P1）：补齐「agent 能改代码却不能提交」的缺口。
// 后端 commands/git.rs 早就有 git_stage / git_unstage / git_commit，
// 但 toolRegistry 只暴露了只读三件套。这里锁住「已注册 + 参数 + 风险分级 + 门禁」。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { checkPermissionGate, getTool, listTools, riskOfTool } from "../src/stores/toolRegistry";
import { useDevmodeStore } from "../src/stores/devmode";

describe("git 写工具注册契约", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("git_stage / git_unstage / git_commit 均已注册", () => {
    const names = listTools().map((t) => t.name);
    expect(names).toContain("git_stage");
    expect(names).toContain("git_unstage");
    expect(names).toContain("git_commit");
  });

  it("git_commit 必须带非空 message", () => {
    const t = getTool("git_commit");
    expect(t?.args.message?.required).toBe(true);
    expect(t?.args.message?.type).toBe("string");
  });

  it("git_stage 的 paths 是数组且非必填（留空=全部）", () => {
    const t = getTool("git_stage");
    expect(t?.args.paths?.type).toBe("array");
    expect(t?.args.paths?.required).toBeFalsy();
  });

  it("暂存可逆 → low；提交写历史 → high", () => {
    expect(riskOfTool("git_stage")).toBe("low");
    expect(riskOfTool("git_unstage")).toBe("low");
    expect(riskOfTool("git_commit")).toBe("high");
  });
});

describe("git 写工具门禁", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useDevmodeStore().runPermission = "auto";
  });

  it("auto 下 stage/unstage 直接放行，不弹黄卡", async () => {
    const confirm = vi.fn(async () => true);
    const ctx = { confirmToolRun: confirm };
    expect((await checkPermissionGate("git_stage", {}, ctx)).allowed).toBe(true);
    expect((await checkPermissionGate("git_unstage", {}, ctx)).allowed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("auto 下 commit 必须弹黄卡确认", async () => {
    const confirm = vi.fn(async () => true);
    expect((await checkPermissionGate("git_commit", { message: "x" }, { confirmToolRun: confirm })).allowed).toBe(
      true,
    );
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("用户拒绝黄卡后 commit 被拦下", async () => {
    const confirm = vi.fn(async () => false);
    const r = await checkPermissionGate("git_commit", { message: "x" }, { confirmToolRun: confirm });
    expect(r.allowed).toBe(false);
    expect(r.deniedReason).toContain("黄卡被用户拒绝");
  });
});
