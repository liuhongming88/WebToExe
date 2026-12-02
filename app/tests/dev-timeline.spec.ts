// @vitest-environment jsdom
// IDE 对话流（DevTimeline）的行为契约：
//   用户气泡 / 助手消息归并 / 实时 Markdown / 思考自动展开与折叠 / 流式光标。
import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import DevTimeline from "../src/components/dev/DevTimeline.vue";
import { streamChunks, chunkFileName } from "../src/utils/devStream";

const LINES = [
  { id: 1, kind: "req", text: "> 做个计算器" },
  { id: 2, kind: "stream", text: "先看目录 D:/proj/a.txt" },
  { id: 3, kind: "reason", text: "用户要的是四则运算" },
  { id: 4, kind: "stream", text: "正在写 **main.cpp**" },
];

function tl(busy: boolean, expanded: number[] = [], extra: Record<string, unknown> = {}) {
  return mount(DevTimeline, {
    props: { lines: LINES, hiddenCount: 0, tailLimit: 120, busy, expandedReasons: new Set(expanded), ...extra },
  });
}

describe("对话流：用户与助手消息", () => {
  it("用户输入渲染成右侧气泡，并去掉旧的「> 」前缀", () => {
    const w = tl(false);
    const bubble = w.find(".msg.user .bubble");
    expect(bubble.exists()).toBe(true);
    expect(bubble.text()).toBe("做个计算器");
  });

  it("连续正文与思考归入同一条助手消息，头像只出现一次", () => {
    const w = tl(false);
    const assistants = w.findAll(".msg.assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0].find(".avatar").text()).toBe("W");
    expect(assistants[0].findAll(".md")).toHaveLength(2);
    expect(assistants[0].text()).toContain("先看目录");
    expect(assistants[0].text()).toContain("正在写");
  });

  it("正文按 Markdown 渲染（粗体 / 代码卡片 / 复制按钮）", () => {
    const w = tl(false);
    expect(w.find(".md strong").text()).toBe("main.cpp");

    const withCode = mount(DevTimeline, {
      props: {
        lines: [{ id: 1, kind: "stream", text: "```cpp\nint main(){}\n```" }],
        hiddenCount: 0,
        tailLimit: 120,
        busy: false,
        expandedReasons: new Set<number>(),
      },
    });
    expect(withCode.find("pre.code-card").exists()).toBe(true);
    expect(withCode.find("pre.code-card .code-lang").text()).toBe("cpp");
    expect(withCode.find("pre.code-card .code-copy").exists()).toBe(true);
  });

  it("流式光标只在运行中出现", () => {
    expect(tl(true).find(".cursor").exists()).toBe(true);
    expect(tl(false).find(".cursor").exists()).toBe(false);
  });

  it("刚发送、首 token 未到：显示「正在思考」占位助手消息", () => {
    const w = mount(DevTimeline, {
      props: {
        lines: [{ id: 1, kind: "req", text: "做个计算器" }],
        hiddenCount: 0,
        tailLimit: 120,
        busy: true,
        expandedReasons: new Set<number>(),
      },
    });
    expect(w.find(".msg.assistant.pending").exists()).toBe(true);
    expect(w.text()).toContain("正在思考");
  });
});

describe("对话流：思考折叠条", () => {
  it("正在流式思考：自动展开并显示「正在思考」", () => {
    const w = mount(DevTimeline, {
      props: {
        lines: LINES.slice(0, 3),
        hiddenCount: 0,
        tailLimit: 120,
        busy: true,
        expandedReasons: new Set<number>(),
      },
    });
    expect(w.find(".think.live").exists()).toBe(true);
    expect(w.find(".think.open").exists()).toBe(true);
    expect(w.find(".think-label").text()).toBe("正在思考");
  });

  it("空闲时默认折叠，展开与否完全听父组件的 expandedReasons", () => {
    expect(tl(false).find(".think.open").exists()).toBe(false);
    expect(tl(false, [3]).find(".think.open").exists()).toBe(true);
    expect(tl(false, [3]).find(".think-text").text()).toBe("用户要的是四则运算");
    expect(tl(false, [3]).find(".think-label").text()).toBe("已深度思考");
  });

  it("点标题把 toggle-reason 交给父组件，自己不改状态", async () => {
    const w = tl(false);
    await w.find(".think-head").trigger("click");
    expect(w.emitted("toggle-reason")).toEqual([[3]]);
    expect(w.find(".think.open").exists()).toBe(false);
  });
});

describe("对话流：文件胶囊", () => {
  it("路径仍是 .file-link 且带 data-file-path，点击代理靠它开预览", () => {
    const w = tl(false);
    const link = w.find(".file-link");
    expect(link.exists()).toBe(true);
    expect(link.attributes("data-file-path")).toBe("D:/proj/a.txt");
    expect(link.find(".fl-ico").exists()).toBe(true);
    expect(link.text()).toMatch(/a\.txt$/);
  });

  it("被截掉的历史行数会明示出来", () => {
    const w = tl(false, [], { hiddenCount: 37 });
    expect(w.find(".tl-fold").text()).toContain("前 37 行已折叠");
  });
});

describe("流式分块（utils/devStream）：保留纯文本分块能力", () => {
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
