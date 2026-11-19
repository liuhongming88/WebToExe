// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

// jsdom 里没有 Tauri IPC：把事件订阅 mock 成空实现，避免未处理的 Promise 异常
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import ConsolePanel from "../src/components/chat/ConsolePanel.vue";
import { useAgentStore, type AgentPhase } from "../src/stores/agent";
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

// 阶段指示灯 UI 已在聊天化重构中移除，映射逻辑收敛到 agent.phaseText getter，
// 状态条（ChatCenter .status-bar）直接展示该文案，这里按真值表逐相断言。
describe("agent.phaseText 阶段文案", () => {
  const cases: Array<[AgentPhase, string]> = [
    ["idle", "待命"],
    ["waiting", "等待网页输出"],
    ["compiling", "本地编译中"],
    ["testing", "运行测试中"],
    ["cooldown", "延时等待（防封）"],
    ["success", "完成"],
    ["failed", "已停止"],
    ["paused", "已接管"],
  ];
  for (const [phase, text] of cases) {
    it(`${phase} → ${text}`, () => {
      setActivePinia(createPinia());
      const agent = useAgentStore();
      agent.phase = phase;
      expect(agent.phaseText).toBe(text);
    });
  }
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
    // V8.4.26 把 ROUTER 对外显示为品牌名 WebToExeLhm（内部 tag 仍为 ROUTER）
    expect(rows[1].find(".tag").text()).toBe("[WebToExeLhm]");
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
