// @vitest-environment jsdom
// 网页实时预览：入口选择 / 变更指纹 / 路径拼装 的纯函数与 store 行为。
// 关键约束：AI 或用户改完文件必须能被指纹察觉（同字节数改动也算，因为 mtime 变了），
// 且预览入口不能跑到 node_modules / dist 这类产物或依赖目录里。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({ listProjectFiles: vi.fn() }));

vi.mock("../src/api/invoke", () => ({
  api: { listProjectFiles: mocks.listProjectFiles },
  errMsg: (e: unknown) => String(e),
}));

import {
  formatRefreshAt,
  joinPreviewPath,
  listHtmlEntries,
  normalizeRelPath,
  pickHtmlEntry,
  previewStamp,
  withCacheBust,
} from "../src/utils/livePreview";
import { useLivePreviewStore } from "../src/stores/livePreview";
import { useLayoutStore } from "../src/stores/layout";

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.listProjectFiles.mockReset();
  localStorage.clear();
});

describe("网页预览：入口选择", () => {
  it("根目录 index.html 优先于子目录 / 示例页", () => {
    const files = [
      { path: "examples/demo.html", bytes: 10 },
      { path: "src/index.html", bytes: 10 },
      { path: "index.html", bytes: 10 },
      { path: "about.html", bytes: 10 },
    ];
    expect(pickHtmlEntry(files)).toBe("index.html");
  });

  it("没有根 index 时选浅层页面，示例/测试页排后面", () => {
    const files = [
      { path: "tests/fixture.html", bytes: 10 },
      { path: "src/pages/list.html", bytes: 10 },
      { path: "docs/readme.html", bytes: 10 },
    ];
    expect(pickHtmlEntry(files)).toBe("src/pages/list.html");
  });

  it("剪掉依赖/产物目录，不让 dist 或 node_modules 抢入口", () => {
    const files = [
      { path: "node_modules/pkg/demo.html", bytes: 10 },
      { path: "dist/index.html", bytes: 10 },
      { path: "index.html", bytes: 10 },
    ];
    expect(listHtmlEntries(files)).toEqual(["index.html"]);
    expect(pickHtmlEntry(files)).toBe("index.html");
  });

  it("完全没有 HTML 时返回 null（面板走空态而不是报错）", () => {
    expect(pickHtmlEntry([{ path: "src/main.cpp", bytes: 1 }])).toBeNull();
  });

  it("反斜杠路径与 ./ 前缀会被归一化", () => {
    expect(normalizeRelPath(".\\src\\index.html")).toBe("src/index.html");
    expect(pickHtmlEntry([{ path: ".\\src\\index.html", bytes: 1 }])).toBe("src/index.html");
  });
});

describe("网页预览：变更指纹", () => {
  it("mtime 变化即指纹变化（同字节数的内容修改也能被察觉）", () => {
    const a = previewStamp([{ path: "index.html", bytes: 100, mtimeMs: 1000 }]);
    const b = previewStamp([{ path: "index.html", bytes: 100, mtimeMs: 2000 }]);
    expect(a).not.toBe(b);
  });

  it("文件增删 / 字节变化都会改变指纹", () => {
    const base = [{ path: "a.css", bytes: 10, mtimeMs: 5 }];
    expect(previewStamp(base)).not.toBe(previewStamp([...base, { path: "b.js", bytes: 1, mtimeMs: 5 }]));
    expect(previewStamp(base)).not.toBe(previewStamp([{ path: "a.css", bytes: 11, mtimeMs: 5 }]));
  });

  it("内容与时间都没变时指纹稳定（不会无故刷新）", () => {
    const files = [
      { path: "index.html", bytes: 100, mtimeMs: 1000 },
      { path: "app.js", bytes: 50, mtimeMs: 900 },
    ];
    expect(previewStamp(files)).toBe(previewStamp([...files]));
  });
});

describe("网页预览：路径与 URL", () => {
  it("根目录 + 相对路径拼成绝对路径（统一正斜杠）", () => {
    expect(joinPreviewPath("E:\\proj\\", "src\\index.html")).toBe("E:/proj/src/index.html");
    expect(joinPreviewPath("E:/proj/", "/index.html")).toBe("E:/proj/index.html");
    expect(joinPreviewPath("", "index.html")).toBe("index.html");
  });

  it("缓存击穿参数按 rev 递增，已带查询串时用 & 续接", () => {
    expect(withCacheBust("http://asset.localhost/E:/p/index.html", 3)).toBe(
      "http://asset.localhost/E:/p/index.html?wte_preview=3",
    );
    expect(withCacheBust("http://x/p.html?a=1", 4)).toBe("http://x/p.html?a=1&wte_preview=4");
    expect(withCacheBust("", 1)).toBe("");
  });

  it("刷新时间文案对秒/分钟分档", () => {
    expect(formatRefreshAt(null)).toBe("尚未刷新");
    expect(formatRefreshAt(1000, 1500)).toBe("刚刚刷新");
    expect(formatRefreshAt(0, 5000)).toBe("尚未刷新");
    expect(formatRefreshAt(1000, 6000)).toBe("5 秒前刷新");
    expect(formatRefreshAt(0 + 1, 120_001)).toContain("分钟前刷新");
  });
});

describe("网页预览 store", () => {
  it("scan 选出入口并记录指纹", async () => {
    mocks.listProjectFiles.mockResolvedValue([
      { path: "index.html", bytes: 100, mtimeMs: 10 },
      { path: "style.css", bytes: 20, mtimeMs: 10 },
    ]);
    const st = useLivePreviewStore();
    await st.scan("E:/proj");
    expect(st.root).toBe("E:/proj");
    expect(st.entry).toBe("index.html");
    expect(st.candidates).toEqual(["index.html"]);
    expect(st.stamp).toBe("2:120:10");
    expect(st.ready).toBe(true);
  });

  it("未选项目 / 无 HTML / 读取失败都落到可读空态", async () => {
    const st = useLivePreviewStore();
    await st.scan(null);
    expect(st.ready).toBe(false);

    mocks.listProjectFiles.mockResolvedValue([{ path: "src/main.cpp", bytes: 1, mtimeMs: 1 }]);
    await st.scan("E:/proj");
    expect(st.entry).toBe("");
    expect(st.candidates).toEqual([]);

    mocks.listProjectFiles.mockRejectedValue(new Error("目录不可读"));
    await st.scan("E:/bad");
    expect(st.error).toContain("目录不可读");
    expect(st.entry).toBe("");
  });

  it("poll 只在意指纹：没变返回 false，变了返回 true", async () => {
    mocks.listProjectFiles.mockResolvedValue([{ path: "index.html", bytes: 100, mtimeMs: 10 }]);
    const st = useLivePreviewStore();
    await st.scan("E:/proj");
    expect(await st.poll()).toBe(false);

    mocks.listProjectFiles.mockResolvedValue([{ path: "index.html", bytes: 100, mtimeMs: 20 }]);
    expect(await st.poll()).toBe(true);
  });

  it("入口被删掉时 poll 自动改选可用入口（不停在已删除文件上）", async () => {
    mocks.listProjectFiles.mockResolvedValue([
      { path: "index.html", bytes: 1, mtimeMs: 10 },
      { path: "about.html", bytes: 1, mtimeMs: 10 },
    ]);
    const st = useLivePreviewStore();
    await st.scan("E:/proj");
    expect(st.entry).toBe("index.html");

    mocks.listProjectFiles.mockResolvedValue([{ path: "about.html", bytes: 1, mtimeMs: 20 }]);
    await st.poll();
    expect(st.entry).toBe("about.html");
    expect(st.candidates).toEqual(["about.html"]);
  });

  it("手选入口会被记住：重新扫描同一项目仍用用户的选择", async () => {
    mocks.listProjectFiles.mockResolvedValue([
      { path: "index.html", bytes: 1, mtimeMs: 10 },
      { path: "admin.html", bytes: 1, mtimeMs: 10 },
    ]);
    const st = useLivePreviewStore();
    await st.scan("E:/proj");
    st.selectEntry("admin.html");
    expect(st.entry).toBe("admin.html");

    await st.scan("E:/proj");
    expect(st.entry).toBe("admin.html");
  });

  it("自动刷新开关持久化到 localStorage", () => {
    const st = useLivePreviewStore();
    expect(st.auto).toBe(true);
    st.setAuto(false);
    expect(localStorage.getItem("webtoexe.preview.auto")).toBe("0");
    st.toggleAuto();
    expect(st.auto).toBe(true);
    expect(localStorage.getItem("webtoexe.preview.auto")).toBe("1");
  });
});

describe("右栏视图切换（代码 / 网页预览）", () => {
  it("setCodeView('preview') 会同时保证右栏可见", () => {
    const layout = useLayoutStore();
    layout.showCode = false;
    layout.setCodeView("preview");
    expect(layout.codeView).toBe("preview");
    expect(layout.showCode).toBe(true);
  });

  it("toggleCodeView 在代码与预览间互切；恢复默认布局回到代码", () => {
    const layout = useLayoutStore();
    layout.toggleCodeView();
    expect(layout.codeView).toBe("preview");
    layout.toggleCodeView();
    expect(layout.codeView).toBe("code");
    layout.setCodeView("preview");
    layout.resetLayout();
    expect(layout.codeView).toBe("code");
  });
});
