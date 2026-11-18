import { describe, expect, it, beforeEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// log store 落盘依赖 IPC，测试环境直接打桩（否则 push 会触发 appendHistoryLog）
vi.mock("../src/api/invoke", () => ({
  api: { appendHistoryLog: vi.fn(async () => {}) },
}));

import { useOfficeStore } from "../src/stores/office";
import { useWatchtowerStore } from "../src/stores/watchtower";
import { useLogStore } from "../src/stores/log";

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("office 工单台账", () => {
  it("投递进待办，默认 P2、无责任人", () => {
    const o = useOfficeStore();
    const t = o.file({ title: "大屏白屏" });
    expect(t).toBeTruthy();
    expect(t!.stage).toBe("inbox");
    expect(t!.priority).toBe("P2");
    expect(t!.to).toBe("");
    expect(o.inbox.length).toBe(1);
  });

  it("dedupKey 相同的未结工单只累计不重复建单", () => {
    const o = useOfficeStore();
    const a = o.file({ title: "编译失败", dedupKey: "watch:compile" });
    const b = o.file({ title: "编译失败", dedupKey: "watch:compile" });
    expect(a!.id).toBe(b!.id);
    expect(o.tickets.length).toBe(1);
    // 结单后再来同键信号，应开新单
    o.resolve(a!.id, "修好了");
    const c = o.file({ title: "编译失败", dedupKey: "watch:compile" });
    expect(c!.id).not.toBe(a!.id);
  });

  it("认领 → 执行中，受阻 → 受阻，解除 → 回到执行中", () => {
    const o = useOfficeStore();
    const t = o.file({ title: "APK 壳", to: "@执行" })!;
    o.pickup(t.id);
    expect(o.doing.length).toBe(1);
    expect(o.doing[0].to).toBe("@执行");
    o.block(t.id, "缺资源");
    expect(o.blocked.length).toBe(1);
    expect(o.blocked[0].logs.at(-1)!.text).toContain("缺资源");
    o.unblock(t.id);
    expect(o.doing.length).toBe(1);
  });

  it("结单留结果，重开回执行中", () => {
    const o = useOfficeStore();
    const t = o.file({ title: "PDF 导出", to: "@生产" })!;
    o.pickup(t.id);
    o.resolve(t.id, "已产出 3 页 PDF");
    expect(o.done.length).toBe(1);
    expect(o.done[0].logs.at(-1)!.text).toContain("已产出");
    o.reopen(t.id);
    expect(o.doing.length).toBe(1);
    expect(o.done.length).toBe(0);
  });

  it("四栏按优先级排序：P0 在 P3 之前", () => {
    const o = useOfficeStore();
    o.file({ title: "低", priority: "P3" });
    o.file({ title: "急", priority: "P0" });
    const inbox = o.columns.find((c) => c.id === "inbox")!.items;
    expect(inbox[0].title).toBe("急");
  });

  it("资源占用只统计执行中/受阻的工单", () => {
    const o = useOfficeStore();
    const a = o.file({ title: "编译", resource: "gxx" })!;
    o.file({ title: "杂项" });
    o.pickup(a.id, "@编译");
    expect(o.usage.gxx).toBe(1);
    o.resolve(a.id, "通过");
    expect(o.usage.gxx).toBe(0);
  });
});

describe("watchtower 值班员", () => {
  it("BUILD 错误归纳成编译类建议，同类信号合并计数", () => {
    const tower = useWatchtowerStore();
    const log = useLogStore();
    log.push("BUILD", "🔨 编译失败（第 1 次）：error C1083", "err");
    tower.sweep();
    expect(tower.top.length).toBe(1);
    expect(tower.top[0].kind).toBe("compile");
    expect(tower.top[0].to).toBe("@编译");

    log.push("BUILD", "🔨 编译失败（第 2 次）：error LNK2019", "err");
    tower.sweep();
    expect(tower.top.length).toBe(1);
    expect(tower.top[0].count).toBe(2);
    expect(tower.top[0].evidence.length).toBe(2);
  });

  it("info 级别与无关 tag 不产生建议", () => {
    const tower = useWatchtowerStore();
    const log = useLogStore();
    log.push("USER", "你好", "info");
    log.push("SYS", "启动完成", "ok");
    tower.sweep();
    expect(tower.top.length).toBe(0);
    expect(tower.totalSignals).toBe(0);
  });

  it("GUARDIAN 熔断是 P0，优先于编译 P1", () => {
    const tower = useWatchtowerStore();
    const log = useLogStore();
    log.push("BUILD", "编译失败", "err");
    tower.sweep();
    log.push("GUARDIAN", "🛡️ Guardian 熔断：30s 无进展", "err");
    tower.sweep();
    expect(tower.top[0].kind).toBe("guard");
    expect(tower.top[0].priority).toBe("P0");
    expect(tower.hasBlocking).toBe(true);
  });

  it("投递后不再出现在待处理建议（open）里", () => {
    const tower = useWatchtowerStore();
    const log = useLogStore();
    log.push("MCP", "MCP Server 启动失败", "err");
    tower.sweep();
    const s = tower.top[0];
    tower.markFiled(s.id);
    expect(tower.open.length).toBe(0);
    expect(tower.suggestions.length).toBe(1);
  });

  it("归纳文本包含在办件数与当日信号分类", () => {
    const tower = useWatchtowerStore();
    const log = useLogStore();
    const o = useOfficeStore();
    o.file({ title: "待办一" });
    log.push("BUILD", "编译失败", "err");
    tower.sweep();
    const text = tower.summarize(o.openCount, o.blocked.length);
    expect(text).toContain("在办 1 件");
    expect(text).toContain("编译");
    expect(text).toContain("首要建议");
  });
});
