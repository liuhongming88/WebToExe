import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  useAutoScavengeStore,
  scanAutoInstallMarker,
  extractAutoKeyword,
} from "../src/stores/autoScavenge";

// mock invoke：autoScavenge store 依赖 api.autoInstallExe / confirmAutoInstall / errMsg
vi.mock("../src/api/invoke", () => ({
  api: {
    autoInstallExe: vi.fn(),
    confirmAutoInstall: vi.fn(),
  },
  errMsg: (e: unknown) => String(e),
}));

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe("scanAutoInstallMarker（网页 RPA 标记正则）", () => {
  it("命中标准标记并剔除原文", () => {
    const r = scanAutoInstallMarker('{"action":"auto_install_exe","keyword":"Trae"}');
    expect(r.found).toBe(true);
    expect(r.keyword).toBe("Trae");
    expect(r.stripped).toBe("");
  });

  it("容忍 JSON 键值间任意空白", () => {
    const r = scanAutoInstallMarker('  { "action" : "auto_install_exe" , "keyword" : "Qoder" }  ');
    expect(r.found).toBe(true);
    expect(r.keyword).toBe("Qoder");
  });

  it("标记嵌在散文里只剔除标记、保留上下文", () => {
    const r = scanAutoInstallMarker('好的，我来接入。{"action":"auto_install_exe","keyword":"ffmpeg"}以上。');
    expect(r.found).toBe(true);
    expect(r.keyword).toBe("ffmpeg");
    expect(r.stripped).toBe("好的，我来接入。以上。");
  });

  it("无标记 / 空文本不误报", () => {
    expect(scanAutoInstallMarker("这是普通回复，没有标记。").found).toBe(false);
    expect(scanAutoInstallMarker("").found).toBe(false);
    expect(scanAutoInstallMarker("").stripped).toBe("");
  });
});

describe("extractAutoKeyword（自然语言关键字）", () => {
  it("「把X装进来」句式", () => {
    expect(extractAutoKeyword("把 Trae 装进来")).toBe("Trae");
  });
  it("「安装X」句式", () => {
    expect(extractAutoKeyword("安装ffmpeg")).toBe("ffmpeg");
  });
  it("「搜索X」句式", () => {
    expect(extractAutoKeyword("搜索 Qoder")).toBe("Qoder");
  });
  it("裸软件名原样返回", () => {
    expect(extractAutoKeyword("ffmpeg")).toBe("ffmpeg");
  });
});

describe("autoScavenge store（确认→允许→搜索编排）", () => {
  it("scanWebReply 命中后进入 confirm 阶段并记录关键字", () => {
    const s = useAutoScavengeStore();
    const r = s.scanWebReply('{"action":"auto_install_exe","keyword":"Trae"}');
    expect(r.found).toBe(true);
    expect(s.stage).toBe("confirm");
    expect(s.pendingKeyword).toBe("Trae");
    expect(s.source).toBe("rpa");
  });

  it("scanWebReply 未命中不打扰", () => {
    const s = useAutoScavengeStore();
    s.scanWebReply("普通回复");
    expect(s.stage).toBe("idle");
  });

  it("rejectConfirm 丢弃请求", () => {
    const s = useAutoScavengeStore();
    s.scanWebReply('{"action":"auto_install_exe","keyword":"Trae"}');
    s.rejectConfirm();
    expect(s.stage).toBe("idle");
    expect(s.pendingKeyword).toBe("");
  });

  it("allowConfirm 触发 runFlow（调用 api.autoInstallExe）", async () => {
    const { api } = await import("../src/api/invoke");
    (api.autoInstallExe as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "installed",
      info: { id: "trae", name: "Trae", type: "skill", methods: ["runExe"] },
    });
    const s = useAutoScavengeStore();
    s.scanWebReply('{"action":"auto_install_exe","keyword":"Trae"}');
    await s.allowConfirm();
    expect(api.autoInstallExe).toHaveBeenCalledWith("Trae");
    expect(s.stage).toBe("done");
    expect(s.result?.ok).toBe(true);
  });

  it("多候选进入 picking 阶段", async () => {
    const { api } = await import("../src/api/invoke");
    (api.autoInstallExe as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "needs_choice",
      keyword: "node",
      candidates: [
        { path: "C:\\Program Files\\nodejs\\node.exe", name: "node.exe" },
        { path: "C:\\nvm\\node.exe", name: "node.exe" },
      ],
    });
    const s = useAutoScavengeStore();
    await s.runFlow("node", "ext");
    expect(s.stage).toBe("picking");
    expect(s.candidates).toHaveLength(2);
  });

  it("confirmChoice 恢复封装（confirm_auto_install 复验黑名单）", async () => {
    const { api } = await import("../src/api/invoke");
    (api.confirmAutoInstall as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "node", name: "Node.js", type: "skill", methods: ["runExe"],
    });
    const s = useAutoScavengeStore();
    s.candidates = [{ path: "C:\\node.exe", name: "node.exe" }];
    s.pendingKeyword = "node";
    s.stage = "picking";
    await s.confirmChoice("C:\\node.exe");
    expect(api.confirmAutoInstall).toHaveBeenCalledWith("C:\\node.exe");
    expect(s.stage).toBe("done");
    expect(s.result?.ok).toBe(true);
  });

  it("空关键字直接报错不发起搜索", async () => {
    const { api } = await import("../src/api/invoke");
    const s = useAutoScavengeStore();
    await s.runFlow("   ", "ext");
    expect(api.autoInstallExe).not.toHaveBeenCalled();
    expect(s.stage).toBe("done");
    expect(s.result?.ok).toBe(false);
  });
});
