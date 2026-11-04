// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

// jsdom 里没有 Tauri IPC：把事件订阅 mock 成空实现，避免未处理的 Promise 异常
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import ConsolePanel from "../src/components/chat/ConsolePanel.vue";
import { useAgentStore } from "../src/stores/agent";
import { useBuildStore } from "../src/stores/build";
import { useLogStore, type LogEntry } from "../src/stores/log";

function mountPanel() {
  const pinia = createPinia();
  setActivePinia(pinia);
  return {
    wrapper: mount(ConsolePanel, { global: { plugins: [pinia] } }),
    agent: useAgentStore(),
    build: useBuildStore(),
    log: useLogStore(),
  };
}

/** 阶段灯当前的文案 + 状态类名（如 "compiling"） */
function readLight(wrapper: VueWrapper) {
  const el = wrapper.find(".status");
  return {
    text: el.text(),
    key: el.classes().find((c) => c !== "status"),
  };
}

/** 改 store 状态后等一次渲染，再读指示灯 */
async function lightAfter(mutate: (ctx: ReturnType<typeof mountPanel>) => void) {
  const ctx = mountPanel();
  mutate(ctx);
  await nextTick();
  return readLight(ctx.wrapper);
}

describe("阶段指示灯", () => {
  it("默认显示待命", async () => {
    expect(await lightAfter(() => {})).toEqual({ text: "待命", key: "idle" });
  });

  it("路由中优先级高于编译中", async () => {
    expect(
      await lightAfter(({ agent, build }) => {
        agent.routing = true;
        build.stage = "compiling";
      }),
    ).toEqual({ text: "路由中", key: "routing" });
  });

  it("抓码写盘时显示提取中", async () => {
    expect(await lightAfter(({ agent }) => (agent.extracting = true))).toEqual({
      text: "提取中",
      key: "extracting",
    });
  });

  it("清洗报错时显示修复中", async () => {
    expect(await lightAfter(({ agent }) => (agent.squashing = true))).toEqual({
      text: "修复中",
      key: "repairing",
    });
  });

  it("构建进行中显示编译中", async () => {
    expect(await lightAfter(({ build }) => (build.stage = "installing_toolchain"))).toEqual({
      text: "编译中",
      key: "compiling",
    });
  });

  it("探针运行时显示测试中", async () => {
    expect(await lightAfter(({ agent }) => (agent.phase = "testing"))).toEqual({
      text: "测试中",
      key: "testing",
    });
  });

  it("等待网页出码时显示生成中", async () => {
    expect(await lightAfter(({ agent }) => (agent.phase = "waiting"))).toEqual({
      text: "生成中",
      key: "generating",
    });
  });

  it("托管成功显示完成", async () => {
    expect(await lightAfter(({ agent }) => (agent.phase = "success"))).toEqual({
      text: "完成",
      key: "done",
    });
  });

  it("托管失败显示已停止", async () => {
    expect(await lightAfter(({ agent }) => (agent.phase = "failed"))).toEqual({
      text: "已停止",
      key: "failed",
    });
  });

  it("用户接管网页时显示已接管", async () => {
    expect(await lightAfter(({ agent }) => (agent.phase = "paused"))).toEqual({
      text: "已接管",
      key: "paused",
    });
  });

  it("手动构建终态：成功 / 失败 / 取消", async () => {
    expect(await lightAfter(({ build }) => (build.stage = "done"))).toEqual({
      text: "构建成功",
      key: "done",
    });
    expect(await lightAfter(({ build }) => (build.stage = "failed"))).toEqual({
      text: "构建失败",
      key: "failed",
    });
    expect(await lightAfter(({ build }) => (build.stage = "canceled"))).toEqual({
      text: "已取消",
      key: "paused",
    });
  });
});

describe("日志区渲染", () => {
  it("按级别着色，Brain / Router 显示友好标签", async () => {
    const { wrapper, log } = mountPanel();
    const entries: LogEntry[] = [
      { id: 1, time: "14:37:26", tag: "BRAIN", text: "路由完成", level: "info" },
      { id: 2, time: "14:37:27", tag: "ROUTER", text: "切换站点", level: "ok" },
      { id: 3, time: "14:37:28", tag: "BUILD", text: "构建失败：PROJECT_NOT_SELECTED", level: "err" },
    ];
    log.entries = entries;
    await nextTick();

    const rows = wrapper.findAll(".row");
    expect(rows).toHaveLength(3);
    expect(rows[0].find(".tag").text()).toBe("[Brain]");
    expect(rows[1].find(".tag").text()).toBe("[Router]");
    expect(rows[2].find(".tag").text()).toBe("[BUILD]");
    expect(rows[2].classes()).toContain("err");
    expect(rows[0].find(".t").text()).toBe("14:37:26");
    expect(rows[0].find(".txt").text()).toBe("路由完成");
  });

  it("没有日志时显示引导空状态", async () => {
    const { wrapper } = mountPanel();
    expect(wrapper.find(".empty").exists()).toBe(true);
  });
});
