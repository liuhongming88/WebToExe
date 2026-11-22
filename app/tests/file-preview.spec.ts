// @vitest-environment jsdom
// 全链路预览契约：
// 1) 聊天流里的本地路径自动渲染成可点击胶囊（图片/文本 → 壳内预览，其它 → 系统打开）
// 2) 图片扩展名判断与只读文本判断（输入胶囊、产物列表共用）
// 3) filePreview store 的打开/关闭与系统打开调用
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";

const h = vi.hoisted(() => ({
  preview: vi.fn(async (path: string) => ({
    name: path.split(/[\\/]/).pop() || path,
    path,
    kind: "image" as const,
    ext: "png",
    bytes: 128,
    text: null,
    dataUrl: "data:image/png;base64,AAAA",
    truncated: false,
  })),
  open: vi.fn(async () => {}),
  reveal: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
// 线路 chip 未配置时直达全局设置（useRouter），mock 必须一并提供
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }),
  useRoute: () => ({ path: "/", query: {} }),
  RouterLink: { name: "RouterLink", template: "<a><slot /></a>" },
}));
vi.mock("../src/api/invoke", () => {
  const generic = () => vi.fn(async () => ({}));
  const api = new Proxy(
    {
      previewLocalFile: h.preview,
      openLocalPath: h.open,
      revealLocalPath: h.reveal,
      getSkills: vi.fn(async () => []),
    },
    { get: (t: Record<string, unknown>, k: string) => (k in t ? t[k] : generic()) },
  );
  return { api, errMsg: (e: unknown) => String(e) };
});

import DevTerminal from "../src/components/dev/DevTerminal.vue";
import { useDevmodeStore } from "../src/stores/devmode";
import { useFilePreviewStore } from "../src/stores/filePreview";
import { isImagePath, isTextPath, fileName } from "../src/utils/fileKind";

function mountTerminal() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(DevTerminal, { global: { plugins: [pinia] } });
  return { wrapper, dev: useDevmodeStore(), preview: useFilePreviewStore() };
}

describe("fileKind 扩展名判断", () => {
  it("识别图片与文本/代码，兼容反斜杠路径", () => {
    expect(isImagePath("D:\\out\\海报.PNG")).toBe(true);
    expect(isImagePath("D:/out/a.webp")).toBe(true);
    expect(isImagePath("D:/out/app.exe")).toBe(false);
    expect(isTextPath("D:/out/b.md")).toBe(true);
    expect(isTextPath("D:/out/main.cpp")).toBe(true);
    expect(isTextPath("D:/out/a.png")).toBe(false);
    expect(fileName("D:/out/中文 名.txt")).toBe("中文 名.txt");
  });
});

describe("DevTerminal 聊天流路径预览", () => {
  beforeEach(() => {
    h.preview.mockClear();
    h.open.mockClear();
  });

  it("把 [生成完毕：D:/xxx/a.png] 渲染成可点击胶囊，点击后内联展开，点缩略图进 Lightbox", async () => {
    const { wrapper, dev, preview } = mountTerminal();
    dev.log("stream", "[生成完毕：D:/out/海报.png]");
    await nextTick();
    await flushPromises();

    const link = wrapper.find(".file-link");
    expect(link.exists()).toBe(true);
    expect(link.attributes("data-file-path")).toBe("D:/out/海报.png");

    await link.trigger("click");
    await flushPromises();
    expect(h.preview).toHaveBeenCalledWith("D:/out/海报.png");
    const inline = wrapper.find(".inline-file-preview img");
    expect(inline.exists()).toBe(true);
    expect(inline.attributes("src")).toContain("data:image/png;base64");
    // 内联展开阶段还没打开全屏 Lightbox
    expect(preview.open).toBe(false);

    await inline.trigger("click");
    await flushPromises();
    expect(preview.open).toBe(true);
    expect(preview.data?.kind).toBe("image");
  });

  it("非图片/文本文件点击后交给系统默认程序", async () => {
    const { wrapper, dev, preview } = mountTerminal();
    dev.log("stream", "[已保存：D:/out/安装包.exe]");
    await nextTick();
    await flushPromises();

    await wrapper.find(".file-link").trigger("click");
    await flushPromises();
    expect(h.preview).not.toHaveBeenCalled();
    expect(h.open).toHaveBeenCalledWith("D:/out/安装包.exe");
    expect(preview.open).toBe(false);
  });

  it("代码块里的路径保持原样，不生成链接", async () => {
    const { wrapper, dev } = mountTerminal();
    dev.log("stream", "```\npath = \"D:/out/a.png\"\n```");
    await nextTick();
    await flushPromises();
    expect(wrapper.find(".file-link").exists()).toBe(false);
    expect(wrapper.html()).toContain("D:/out/a.png");
  });
});

describe("filePreview store", () => {
  it("close 清空数据；系统打开与定位目录复用当前路径", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useFilePreviewStore();
    await store.show("D:/out/a.png");
    expect(store.open).toBe(true);
    expect(store.data?.path).toBe("D:/out/a.png");

    expect(await store.openWithSystem()).toBe("");
    expect(h.open).toHaveBeenCalledWith("D:/out/a.png");
    expect(await store.reveal()).toBe("");
    expect(h.reveal).toHaveBeenCalledWith("D:/out/a.png");

    store.close();
    expect(store.open).toBe(false);
    expect(store.data).toBeNull();
  });

  it("读取失败时记录错误而不是崩溃", async () => {
    h.preview.mockRejectedValueOnce(new Error("文件不存在"));
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useFilePreviewStore();
    await store.show("D:/missing.png");
    expect(store.open).toBe(true);
    expect(store.data).toBeNull();
    expect(store.error).toContain("文件不存在");
  });
});
