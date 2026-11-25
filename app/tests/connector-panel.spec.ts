// @vitest-environment jsdom
// V9.1 连接器面板回归：凭据表单只提交前端输入、密钥字段用密码框、保存后刷新状态。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  presets: vi.fn(),
  status: vi.fn(),
  save: vi.fn(),
  savedPayload: {} as Record<string, string>,
  callPluginMethod: vi.fn(),
  openUrl: vi.fn(),
}));

vi.mock("../src/api/invoke", () => ({
  api: {
    connectorPresets: mocks.presets,
    connectorStatus: mocks.status,
    connectorSave: mocks.save,
    callPluginMethod: mocks.callPluginMethod,
    openUrl: mocks.openUrl,
    getPlugins: vi.fn().mockResolvedValue([]),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import ConnectorPanel from "../src/components/hub/ConnectorPanel.vue";

const presets = [
  {
    id: "github",
    name: "GitHub 代码托管",
    icon: "🐙",
    summary: "用 PAT 提交/推送与发布",
    pluginId: "connector-github",
    fields: [
      { key: "token", label: "Personal Access Token", placeholder: "ghp_…", secret: true, required: true },
      { key: "repo", label: "默认仓库（可选）", placeholder: "owner/repo", secret: false, required: false },
    ],
    actions: ["test", "status", "init", "commit", "push", "release"],
    homepage: "https://github.com/settings/tokens",
  },
];

const statuses = [
  {
    id: "github",
    name: "GitHub 代码托管",
    pluginId: "connector-github",
    installed: false,
    enabled: false,
    hasCredential: false,
    version: "",
  },
];

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.presets.mockResolvedValue(presets);
  mocks.status.mockResolvedValue(statuses);
  mocks.save.mockImplementation(async (_id: string, cfg: Record<string, string>) => {
    // 组件保存成功后会清空表单；这里在调用时快照，避免断言时读到已被清空的对象
    mocks.savedPayload = { ...cfg };
    return { id: "connector-github", name: "GitHub 代码托管" };
  });
});

describe("连接器面板", () => {
  it("渲染预设与可用动作，密钥字段为密码框", async () => {
    const wrapper = mount(ConnectorPanel);
    await flushPromises();
    expect(wrapper.find(".cn-title").text()).toContain("GitHub");
    expect(wrapper.text()).toContain("push");
    const inputs = wrapper.findAll(".cn-field input");
    expect(inputs.length).toBe(2);
    expect(inputs[0].attributes("type")).toBe("password");
    expect(inputs[1].attributes("type")).toBe("text");
    wrapper.unmount();
  });

  it("保存时只提交表单值，并刷新接入状态", async () => {
    const wrapper = mount(ConnectorPanel);
    await flushPromises();
    const inputs = wrapper.findAll(".cn-field input");
    await inputs[0].setValue("ghp_test_token");
    await inputs[1].setValue("owner/repo");
    await wrapper.find(".cn-btn.primary").trigger("click");
    await flushPromises();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0][0]).toBe("github");
    expect(mocks.savedPayload).toMatchObject({ token: "ghp_test_token", repo: "owner/repo" });
    // 保存后清空输入框（凭据不回显），并重新拉取状态
    expect((inputs[0].element as HTMLInputElement).value).toBe("");
    expect(mocks.status).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("未接入时测试连接按钮禁用", async () => {
    const wrapper = mount(ConnectorPanel);
    await flushPromises();
    const buttons = wrapper.findAll(".cn-btn");
    const testBtn = buttons.find((b) => b.text().includes("测试连接"));
    expect(testBtn?.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
});
