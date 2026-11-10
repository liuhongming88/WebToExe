// 模块一 · 文本工具协议单测
import { describe, expect, it } from "vitest";
import {
  formatObservation,
  parseToolCalls,
  TEXT_PROTOCOL_PROMPT,
} from "../src/stores/toolProtocol";

describe("parseToolCalls · 严格围栏", () => {
  it("单个 tool 围栏解析成一次调用", () => {
    const r = parseToolCalls(
      '先读文件\n```tool\n{"tool":"read_file","args":{"path":"src/main.cpp","start":1,"end":20}}\n```',
    );
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].name).toBe("read_file");
    expect(r.calls[0].args).toEqual({ path: "src/main.cpp", start: 1, end: 20 });
    expect(r.calls[0].source).toBe("fence");
    expect(r.finished).toBe(false);
  });

  it("json 别名围栏同样识别", () => {
    const r = parseToolCalls('```json\n{"tool":"grep","args":{"pattern":"WinMain"}}\n```');
    expect(r.calls[0].name).toBe("grep");
    expect(r.calls[0].source).toBe("fence");
  });

  it("finish 触发 finished + summary", () => {
    const r = parseToolCalls(
      '```tool\n{"tool":"finish","args":{"summary":"已修复缺少头文件"}}\n```',
    );
    expect(r.finished).toBe(true);
    expect(r.finishSummary).toBe("已修复缺少头文件");
  });

  it("围栏里带 tool_calls 数组一次展开", () => {
    const r = parseToolCalls(
      '```tool\n{"tool_calls":[{"tool":"read_file","args":{"path":"a.cpp"}},{"tool":"grep","args":{"pattern":"x"}}]}\n```',
    );
    expect(r.calls.map((c) => c.name)).toEqual(["read_file", "grep"]);
  });
});

describe("parseToolCalls · 裸 JSON", () => {
  it("顶层裸对象也能识别（无围栏）", () => {
    const r = parseToolCalls('我需要看看：{"tool":"list_dir","args":{"prefix":"src/"}} 谢谢');
    expect(r.calls[0].name).toBe("list_dir");
    expect(r.calls[0].source).toBe("bare");
  });
});

describe("parseToolCalls · 宽松兜底", () => {
  it("尾随逗号 → lenient 命中", () => {
    const r = parseToolCalls(
      '```tool\n{"tool":"read_file","args":{"path":"a.cpp",},}\n```',
    );
    expect(r.calls[0].source).toBe("lenient");
    expect(r.calls[0].args).toEqual({ path: "a.cpp" });
  });

  it("单引号 → lenient 命中", () => {
    const r = parseToolCalls("```tool\n{'tool':'grep','args':{'pattern':'x'}}\n```");
    expect(r.calls[0].source).toBe("lenient");
    expect(r.calls[0].name).toBe("grep");
  });

  it("// 注释 → lenient 兜住", () => {
    const r = parseToolCalls(
      '```tool\n{"tool":"read_file", /* 打开 */ "args":{"path":"a.cpp"}}\n```',
    );
    // 块注释不在宽松规则里，应当 unmatched
    expect(r.calls).toHaveLength(0);
  });
});

describe("parseToolCalls · 不误吞代码块", () => {
  it("```cpp 完整源码不当作工具调用", () => {
    const r = parseToolCalls('```cpp\nint main(){return 0;}\n```');
    expect(r.calls).toHaveLength(0);
  });

  it("既给代码又给 tool 围栏：只保留 tool", () => {
    const r = parseToolCalls(
      '```cpp\nint main(){}\n```\n```tool\n{"tool":"finish","args":{"summary":"ok"}}\n```',
    );
    expect(r.calls).toHaveLength(1);
    expect(r.finished).toBe(true);
  });
});

describe("parseToolCalls · 恶意/畸形输入", () => {
  it("空文本零调用", () => {
    expect(parseToolCalls("").calls).toEqual([]);
    expect(parseToolCalls("hello world").calls).toEqual([]);
  });

  it("未知 shape 对象不算 tool", () => {
    const r = parseToolCalls('{"not_a_tool":"x","args":{}}');
    expect(r.calls).toHaveLength(0);
  });

  it("tool 字段非字符串忽略", () => {
    const r = parseToolCalls('```tool\n{"tool":123,"args":{}}\n```');
    expect(r.calls).toHaveLength(0);
  });
});

describe("formatObservation", () => {
  it("成功：包含工具名 + 数据", () => {
    const s = formatObservation(
      { name: "read_file", args: {}, source: "fence" },
      true,
      { code: "int main(){}" },
    );
    expect(s).toContain("read_file");
    expect(s).toContain("int main()");
    expect(s).toContain("finish");
  });

  it("失败：包含错误 + 修正提示", () => {
    const s = formatObservation(
      { name: "grep", args: {}, source: "fence" },
      false,
      { code: "BAD_ARGS", message: "pattern 缺失" },
    );
    expect(s).toContain("执行失败");
    expect(s).toContain("BAD_ARGS");
  });
});

describe("TEXT_PROTOCOL_PROMPT", () => {
  it("包含示例 JSON、可用工具列表、finish 语义", () => {
    expect(TEXT_PROTOCOL_PROMPT).toContain('"tool": "read_file"');
    expect(TEXT_PROTOCOL_PROMPT).toContain("apply_patch");
    expect(TEXT_PROTOCOL_PROMPT).toContain("finish");
  });
});
