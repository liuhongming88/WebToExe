// @vitest-environment jsdom
// 「＋」分析上下文 & 「打开已有目录」的契约测试。
// 核心约束：＋ 里选的目录/文件只作为分析素材（胶囊），绝不写 project.root；
// 切换构建目标只能走「新建项目 → 打开已有目录」。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { nextTick } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const h = vi.hoisted(() => ({
  openDialog: vi.fn(),
  dispatch: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.openDialog }));
// 线路 chip 未配置时直达全局设置（useRouter），mock 必须一并提供
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }),
  useRoute: () => ({ path: "/", query: {} }),
  RouterLink: { name: "RouterLink", template: "<a><slot /></a>" },
}));
vi.mock("../src/api/invoke", () => {
  const generic = () => vi.fn(async () => ({}));
  const api = new Proxy(
    { getSkills: vi.fn(async () => []) },
    { get: (t: Record<string, unknown>, k: string) => (k in t ? t[k] : generic()) },
  );
  return { api, errMsg: (e: unknown) => String(e) };
});

import DevTerminal from "../src/components/dev/DevTerminal.vue";
import NewProjectPopover from "../src/components/layout/NewProjectPopover.vue";
import { useDevmodeStore } from "../src/stores/devmode";
import { useAgentStore } from "../src/stores/agent";
import { useOrchestratorStore } from "../src/stores/orchestrator";
import { useProjectStore } from "../src/stores/project";

function mountTerminal() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const orch = useOrchestratorStore();
  (orch as unknown as { dispatch: typeof h.dispatch }).dispatch = h.dispatch;
  const wrapper = mount(DevTerminal, { global: { plugins: [pinia] } });
  return { wrapper, project: useProjectStore() };
}

/**
 * ＋ 触发按钮已从悬浮岛搬回 composer 最左侧（V8.5 极简：工具岛退场），
 * 直接点这颗按钮打开 mini 菜单，与用户真实操作路径一致。
 */
async function openPlusMenu(wrapper: ReturnType<typeof mount>): Promise<void> {
  await wrapper.find("button.icon.plus").trigger("click");
  await flushPromises();
}

describe("DevTerminal ＋ 分析上下文", () => {
  beforeEach(() => {
    h.openDialog.mockReset();
    h.dispatch.mockClear();
  });

  it("中间聊天面板过滤 [CHAT]/[SYS] 历史脏数据，只留用户输入与 AI 回复", async () => {
    const { wrapper } = mountTerminal();
    const dev = useDevmodeStore();
    dev.lines = [
      { id: 1, kind: "req", text: "> 你好" },
      { id: 2, kind: "ok", text: "[CHAT] 已回复，本轮未生成代码，也未触发编译" },
      { id: 3, kind: "stream", text: "你好，有什么需要帮忙的？" },
      { id: 4, kind: "sys", text: "[SYS] 状态：等待中" },
    ];
    await nextTick();
    const text = wrapper.text();
    expect(text).toContain("你好，有什么需要帮忙的？");
    expect(text).not.toContain("[CHAT]");
    expect(text).not.toContain("[SYS]");
  });

  it("工具参数缺失的原始异常会被润色成人话，不把底层报错怼给用户", async () => {
    const { wrapper } = mountTerminal();
    const dev = useDevmodeStore();
    dev.lines = [
      {
        id: 1,
        kind: "stream",
        text: "上一步失败原因：调用 write_file 时漏传了 code 参数 (空参数)。现在补上完整源码重试。",
      },
    ];
    await nextTick();
    const text = wrapper.text();
    expect(text).toContain("主脑构建参数时手滑了");
    expect(text).not.toContain("漏传");
    expect(text).not.toContain("空参数");
  });

  it("API 模式硬拦截网页 RPA 事件，风控文案不会写进状态栏", () => {
    const dev = useDevmodeStore();
    dev.enabled = true;
    const agent = useAgentStore();
    agent.status = "待命";
    agent.onStatus({ stage: "rpa-abort", message: "网页状态异常或被风控" } as never);
    expect(agent.status).toBe("待命");
  });

  it("＋ 菜单置顶新建项目，并提供目录/文件分析入口", async () => {
    const { wrapper } = mountTerminal();
    await openPlusMenu(wrapper);
    const text = wrapper.text();
    expect(text).toContain("新建项目");
    expect(text).toContain("打开目录");
    expect(text).toContain("打开文件");
    expect(text).not.toContain("项目：");
  });

  it("选中目录后只挂胶囊，不改变 project.root", async () => {
    h.openDialog.mockResolvedValue("D:/rea-demo");
    const { wrapper, project } = mountTerminal();
    await openPlusMenu(wrapper);
    await wrapper.findAll(".mini-item")[1].trigger("click");
    await flushPromises();

    expect(wrapper.find(".ctx-pill").exists()).toBe(true);
    expect(wrapper.find(".ctx-name").text()).toBe("rea-demo");
    expect(project.root).toBeFalsy();
    expect(h.openDialog).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: false }),
    );
  });

  it("打开文件同样挂胶囊，且请求的是文件选择器", async () => {
    h.openDialog.mockResolvedValue("D:/rea-demo/src/main.cpp");
    const { wrapper } = mountTerminal();
    await openPlusMenu(wrapper);
    await wrapper.findAll(".mini-item")[2].trigger("click");
    await flushPromises();

    expect(wrapper.find(".ctx-name").text()).toBe("main.cpp");
    expect(h.openDialog).toHaveBeenCalledWith(
      expect.objectContaining({ directory: false, multiple: false }),
    );
  });

  it("「立即生成分析」自动填好分析 Prompt 并直接发送", async () => {
    h.openDialog.mockResolvedValue("D:/rea-demo");
    const { wrapper } = mountTerminal();
    await openPlusMenu(wrapper);
    await wrapper.findAll(".mini-item")[1].trigger("click");
    await flushPromises();

    await wrapper.find(".ctx-run").trigger("click");
    await flushPromises();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const prompt = h.dispatch.mock.calls[0][0] as string;
    expect(prompt).toContain("请分析这个项目：D:/rea-demo");
    expect(prompt).toContain("【本次操作目标】");
    // 发送后胶囊清空
    expect(wrapper.find(".ctx-pill").exists()).toBe(false);
  });

  it("正常发送时把胶囊路径作为上下文拼在需求后面", async () => {
    h.openDialog.mockResolvedValue("D:/rea-demo");
    const { wrapper } = mountTerminal();
    await openPlusMenu(wrapper);
    await wrapper.findAll(".mini-item")[1].trigger("click");
    await flushPromises();

    await wrapper.find("textarea").setValue("帮我梳理这个项目的架构");
    await wrapper.find("button.send").trigger("click");
    await flushPromises();

    const prompt = h.dispatch.mock.calls[0][0] as string;
    expect(prompt).toContain("帮我梳理这个项目的架构");
    expect(prompt).toContain("项目目录：D:/rea-demo");
  });

  it("胶囊可以单独移除", async () => {
    h.openDialog.mockResolvedValue("D:/rea-demo");
    const { wrapper } = mountTerminal();
    await openPlusMenu(wrapper);
    await wrapper.findAll(".mini-item")[1].trigger("click");
    await flushPromises();

    await wrapper.find(".ctx-x").trigger("click");
    expect(wrapper.find(".ctx-pill").exists()).toBe(false);
  });
});

describe("模型芯片：切模型后必须跟着变（真机回归）", () => {
  it("挂载即重读网关配置，不会停留在启动时的旧模型", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const dev = useDevmodeStore();
    const spy = vi.spyOn(dev, "loadGateway").mockResolvedValue(undefined);
    mount(DevTerminal, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(spy).toHaveBeenCalled();
  });

  it("手动模式显示具体模型名；自动择优显示「自动择优」而不是代表通道", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const dev = useDevmodeStore();
    // 挂载会主动重读配置（正是本次修复点），这里拦掉以免覆盖下面预设的芯片状态
    vi.spyOn(dev, "loadGateway").mockResolvedValue(undefined);
    dev.gatewayAuto = false;
    dev.gateway = { baseUrl: "https://api.agnes-ai.cn/v1", model: "agnes-3.0-flash", apiKey: "k" };
    const w1 = mount(DevTerminal, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(w1.find(".mc-name").text()).toBe("agnes-3.0-flash");

    await w1.setProps({});
    dev.gatewayAuto = true;
    await nextTick();
    expect(w1.find(".mc-name").text()).toContain("自动择优");
  });
});

describe("NewProjectPopover 打开已有目录", () => {
  it("点击后调用 project.pick 并关闭面板，且不触发创建项目", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const project = useProjectStore();
    project.pick = vi.fn(async () => {
      project.root = "D:/repo/existing";
    }) as unknown as typeof project.pick;

    const wrapper = mount(NewProjectPopover, {
      props: { visible: true },
      global: { plugins: [pinia], stubs: { teleport: true } },
    });

    const btn = wrapper.find(".np-open-existing");
    expect(btn.exists()).toBe(true);
    expect(btn.text()).toContain("打开已有目录");
    await btn.trigger("click");
    await flushPromises();

    expect(project.pick).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted("update:visible")?.[0]).toEqual([false]);
  });
});
