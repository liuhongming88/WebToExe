// @vitest-environment jsdom
// 时间脊柱（DevTimeline）的行为契约：拆分自 DevTerminal 后，「谁折叠、谁发光」的规则在这里钉住。
import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import DevTimeline from "../src/components/dev/DevTimeline.vue";
import { streamChunks, chunkFileName } from "../src/utils/devStream";

const LINES = [
  { id: 1, kind: "req", text: "做个计算器" },
  { id: 2, kind: "stream", text: "先看目录 D:/proj/a.txt" },
  { id: 3, kind: "reason", text: "用户要的是四则运算" },
  { id: 4, kind: "stream", text: "正在写 main.cpp" },
];

function tl(busy: boolean, expanded: number[] = [], extra: Record<string, unknown> = {}) {
  return mount(DevTimeline, {
    props: { lines: LINES, hiddenCount: 0, tailLimit: 120, busy, expandedReasons: new Set(expanded), ...extra },
  });
}

describe("时间脊柱：运行中只有一个发光焦点", () => {
  it("运行中：最后一个活节点发光，它之前的正文折成一行", () => {
    const w = tl(true);
    const now = w.findAll(".tl-node.now");
    expect(now).toHaveLength(1);
    expect(now[0].classes()).toContain("stream");
    expect(now[0].find(".stream-plain").text()).toBe("正在写 main.cpp");
    // id=2 的正文在活节点之前 → 折叠；用户输入（req）与思考（reason）不参与正文折叠
    const past = w.findAll(".tl-node.past");
    expect(past).toHaveLength(1);
    expect(past[0].find(".stream-plain").text()).toContain("先看目录");
  });

  it("运行中如果正在思考：思考节点就是发光焦点", () => {
    const w = mount(DevTimeline, {
      props: { lines: LINES.slice(0, 3), hiddenCount: 0, tailLimit: 120, busy: true, expandedReasons: new Set<number>() },
    });
    const now = w.findAll(".tl-node.now");
    expect(now).toHaveLength(1);
    expect(now[0].classes()).toContain("reason");
  });

  it("空闲：没有发光节点，也没有折叠正文", () => {
    const w = tl(false);
    expect(w.findAll(".tl-node.now")).toHaveLength(0);
    expect(w.findAll(".tl-node.past")).toHaveLength(0);
    expect(w.findAll(".cursor")).toHaveLength(0);
  });

  it("点折叠的正文可以展开，且只展开点的那一条", async () => {
    const w = mount(DevTimeline, {
      props: {
        lines: [...LINES, { id: 5, kind: "stream", text: "上一段" }, { id: 6, kind: "stream", text: "当前段" }],
        hiddenCount: 0, tailLimit: 120, busy: true, expandedReasons: new Set<number>(),
      },
    });
    expect(w.findAll(".tl-node.past")).toHaveLength(3);
    await w.findAll(".tl-node.past")[0].find(".stream-plain").trigger("click");
    expect(w.findAll(".tl-node.past")).toHaveLength(2);
  });

  it("光标只在运行中出现", () => {
    expect(tl(true).find(".cursor").exists()).toBe(true);
    expect(tl(false).find(".cursor").exists()).toBe(false);
  });
});

describe("时间脊柱：思考折叠条", () => {
  it("默认折叠，展开与否完全听父组件的 expandedReasons", () => {
    expect(tl(false).find(".think.open").exists()).toBe(false);
    expect(tl(false, [3]).find(".think.open").exists()).toBe(true);
    expect(tl(false, [3]).find(".think-text").text()).toBe("用户要的是四则运算");
  });

  it("点标题把 toggle-reason 交给父组件，自己不改状态", async () => {
    const w = tl(false);
    await w.find(".think-head").trigger("click");
    expect(w.emitted("toggle-reason")).toEqual([[3]]);
    expect(w.find(".think.open").exists()).toBe(false);
  });
});

describe("时间脊柱：文件胶囊与原终端行为一致", () => {
  it("路径仍是 .file-link 且带 data-file-path，点击代理靠它开预览", () => {
    const w = tl(false);
    const link = w.find(".file-link");
    expect(link.exists()).toBe(true);
    expect(link.attributes("data-file-path")).toBe("D:/proj/a.txt");
    // 胶囊 = 文件类型图标 + 文件名（和原终端一致）
    expect(link.find(".fl-ico").exists()).toBe(true);
    expect(link.text()).toMatch(/a\.txt$/);
  });

  it("正文被折叠时点文件胶囊：交给预览，不会只展开不打开", async () => {
    const w = tl(true);
    const link = w.find(".tl-node.past .file-link");
    await link.trigger("click");
    expect(w.findAll(".tl-node.past")).toHaveLength(1);
  });

  it("被截掉的历史行数会明示出来", () => {
    const w = tl(false, [], { hiddenCount: 37 });
    expect(w.find(".tl-fold").text()).toContain("前 37 行已折叠");
  });
});

describe("流式分块（utils/devStream）：从 DevTerminal 原样迁出", () => {
  it("围栏里的代码单独成块，围栏外的路径单独成块", () => {
    const chunks = streamChunks("保存到 D:/proj/a.png\n```cpp\nint main(){}\n```");
    expect(chunks.map((c) => c.kind)).toEqual(["text", "path", "text", "code"]);
    expect(chunks[1].v).toBe("D:/proj/a.png");
    expect(chunks[3]).toMatchObject({ v: "int main(){}\n", lang: "cpp" });
  });

  it("代码块没闭合时，正在往外冒的代码照样显示", () => {
    const chunks = streamChunks("```py\nprint(1)");
    expect(chunks).toEqual([{ kind: "code", v: "print(1)", lang: "py" }]);
  });

  it("只有围栏头、正文还没到：不留语言名残影", () => {
    expect(streamChunks("```cpp\n")).toEqual([]);
    expect(streamChunks("")).toEqual([]);
  });

  it("路径尾部标点不算路径，太短或不含分隔符的不算路径", () => {
    expect(streamChunks("[已保存：D:/proj/b.txt]")).toEqual([
      { kind: "text", v: "[已保存：" },
      { kind: "path", v: "D:/proj/b.txt" },
      { kind: "text", v: "]" },
    ]);
    expect(streamChunks("版本 1.2.3 没有路径")).toEqual([{ kind: "text", v: "版本 1.2.3 没有路径" }]);
  });

  it("胶囊只显示文件名", () => {
    expect(chunkFileName("D:/proj/src/main.cpp")).toBe("main.cpp");
    expect(chunkFileName("C:\\proj\\a.png")).toBe("a.png");
  });
});
