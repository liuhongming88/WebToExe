// @vitest-environment jsdom
// batch_tool 工具契约：随包脚本与源码逐字节一致 + 注册 / 风险 / 门禁契约。
// 背景：真机上用户要「批量处理指定目录里的文件」，agent 却只回了一段 `batch_tool <目录> [操作]`
// 用法说明（分析了 4 万多字上下文就产出这个）。根因是没有可调用的批量工具——模型只能复述脚本用法。
// 修复：把 batch_tool 注册成真工具（默认 dry-run，apply:true 才落盘），并让随包副本与源码强一致。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { checkPermissionGate, getTool, riskOfTool } from "../src/stores/toolRegistry";
import { useDevmodeStore } from "../src/stores/devmode";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(REPO, "app", "scripts", "batch_tool.mjs");
const RES = path.join(REPO, "app", "src-tauri", "resources", "batch_tool.mjs");

describe("batch_tool 随包脚本漂移守卫", () => {
  it("resources 副本与 app/scripts 源码逐字节一致", () => {
    expect(readFileSync(RES)).toEqual(readFileSync(SRC));
  });

  it("安装包资源清单收录 batch_tool.mjs（否则安装版找不到脚本）", () => {
    const conf = readFileSync(path.join(REPO, "app", "src-tauri", "tauri.conf.json"), "utf8");
    expect(conf).toContain("resources/batch_tool.mjs");
  });
});

describe("batch_tool 注册与门禁", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useDevmodeStore().runPermission = "auto";
  });

  it("已注册为 on-demand 工具，描述要求直接调用而不是回用法", () => {
    const t = getTool("batch_tool");
    expect(t).toBeTruthy();
    expect(t?.tier).toBe("on-demand");
    expect(t?.description).toContain("不要只回用法说明");
    expect(t?.description).toContain("dry-run");
    expect(t?.args.dir?.required).toBe(true);
    expect(t?.args.apply?.type).toBe("boolean");
    // 列入高危集合，才能在 apply:true 时被门禁拦下确认
    expect(riskOfTool("batch_tool")).toBe("high");
  });

  it("dry-run 在 auto 下直接放行；apply:true 才弹黄卡确认", async () => {
    const confirm = vi.fn(async () => true);
    const ctx = { confirmToolRun: confirm };
    expect((await checkPermissionGate("batch_tool", { apply: false }, ctx)).allowed).toBe(true);
    expect((await checkPermissionGate("batch_tool", {}, ctx)).allowed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect((await checkPermissionGate("batch_tool", { apply: true }, ctx)).allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("manual 模式下 apply:true 必须确认；dry-run 只读不弹卡", async () => {
    useDevmodeStore().runPermission = "manual";
    const confirm = vi.fn(async () => true);
    expect((await checkPermissionGate("batch_tool", {}, { confirmToolRun: confirm })).allowed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect((await checkPermissionGate("batch_tool", { apply: true }, { confirmToolRun: confirm })).allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});