// 步骤 3 · Tool Call 救援插件单测：免费池小模型的三种「格式乱飘」形态都能救回来，
// 且不合法的工具名 / 缺必填参数必须被丢弃（宁可不救，也不造假调用）。
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {},
}));

import {
  balanceFix,
  parseLooseArgs,
  rescueArguments,
  salvageToolCalls,
  tryParseJson,
} from "../src/stores/toolSalvage";

describe("salvageToolCalls · 围栏 JSON", () => {
  it("```json 围栏里的 {name, arguments} 能救出来", () => {
    const content = [
      "我来读取入口文件：",
      "```json",
      '{ "name": "read_file", "arguments": { "path": "src/main.cpp" } }',
      "```",
    ].join("\n");
    const r = salvageToolCalls(content);
    expect(r.strategy).toBe("fence");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].name).toBe("read_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "src/main.cpp" });
  });

  it("带 tool_calls / function 外壳的 OpenAI 形态也能救", () => {
    const content = [
      "```json",
      JSON.stringify({
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.cpp"}' } },
          { id: "c2", type: "function", function: { name: "grep", arguments: { pattern: "main" } } },
        ],
      }),
      "```",
    ].join("\n");
    const r = salvageToolCalls(content);
    expect(r.calls.map((c) => c.name)).toEqual(["read_file", "grep"]);
    expect(JSON.parse(r.calls[1].arguments)).toEqual({ pattern: "main" });
  });

  it("{tool: args} 单键形态能救", () => {
    const r = salvageToolCalls('```json\n{"read_file": {"path": "b.cpp"}}\n```');
    expect(r.calls[0].name).toBe("read_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "b.cpp" });
  });
});

describe("salvageToolCalls · 半截 / 畸形 JSON", () => {
  it("少右括号的截断 JSON 会补括号救回来", () => {
    const content = '{"name":"read_file","arguments":{"path":"src/main.cpp"';
    const r = salvageToolCalls(content);
    expect(r.calls).toHaveLength(1);
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "src/main.cpp" });
  });

  it("尾随逗号 + 单引号也能救", () => {
    const content = "```json\n{'name':'read_file','arguments':{'path':'x.cpp',},}\n```";
    const r = salvageToolCalls(content);
    expect(r.calls[0]?.name).toBe("read_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "x.cpp" });
  });

  it("content 同义词自动改成 write_file 需要的 code", () => {
    const r = salvageToolCalls(
      '{"name":"write_file","arguments":{"path":"a.cpp","content":"int main(){return 0;}"}}',
    );
    expect(r.calls[0].name).toBe("write_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({
      path: "a.cpp",
      code: "int main(){return 0;}",
    });
  });
});

describe("salvageToolCalls · 纯文本", () => {
  it("read_file(path=\"...\") 调用语法能救", () => {
    const r = salvageToolCalls('我需要先调用 read_file(path="src/main.cpp") 看看现状。');
    expect(r.strategy).toBe("regex-args");
    expect(r.calls[0].name).toBe("read_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "src/main.cpp" });
  });

  it("「工具名 + key: value 清单」能救（只取该工具声明过的键）", () => {
    const content = ["调用工具 read_file", "path: src/main.cpp", "无关字段: 乱七八糟"].join("\n");
    const r = salvageToolCalls(content);
    expect(r.calls[0].name).toBe("read_file");
    expect(JSON.parse(r.calls[0].arguments)).toEqual({ path: "src/main.cpp" });
  });
});

describe("salvageToolCalls · 必须拒绝的情形", () => {
  it("纯代码块（模型在给最终答案）不救援", () => {
    const r = salvageToolCalls("```cpp\nint main(){return 0;}\n```");
    expect(r.calls).toHaveLength(0);
    expect(r.strategy).toBeNull();
  });

  it("未知工具名丢弃", () => {
    const r = salvageToolCalls('{"name":"rm_rf_everything","arguments":{"path":"/"}}');
    expect(r.calls).toHaveLength(0);
  });

  it("ask_user 已接入澄清 UI：带 question 时可被救援", () => {
    const r = salvageToolCalls('{"name":"ask_user","arguments":{"question":"要继续吗"}}');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].name).toBe("ask_user");
  });

  it("未注册工具名丢弃", () => {
    const r = salvageToolCalls('{"name":"totally_not_a_tool","arguments":{"x":1}}');
    expect(r.calls).toHaveLength(0);
  });

  it("缺必填参数（write_file 无 code）丢弃", () => {
    const r = salvageToolCalls('{"name":"write_file","arguments":{"path":"a.cpp"}}');
    expect(r.calls).toHaveLength(0);
  });

  it("空内容不救援", () => {
    expect(salvageToolCalls("").calls).toHaveLength(0);
  });
});

describe("rescueArguments · 原生 tool_calls 的参数整形", () => {
  it("合法 JSON 原样通过", () => {
    expect(JSON.parse(rescueArguments('{"path":"a.cpp"}', "read_file"))).toEqual({ path: "a.cpp" });
  });

  it("围栏包裹的 JSON 拆围栏", () => {
    const raw = '```json\n{"path":"a.cpp"}\n```';
    expect(JSON.parse(rescueArguments(raw, "read_file"))).toEqual({ path: "a.cpp" });
  });

  it("尾随逗号修复", () => {
    expect(JSON.parse(rescueArguments('{"path":"a.cpp",}', "read_file"))).toEqual({ path: "a.cpp" });
  });

  it("改不动的裸文本原样返回（交给 BAD_ARGS）", () => {
    expect(rescueArguments("这不是 JSON", "read_file")).toBe("这不是 JSON");
  });
});

describe("底层工具函数", () => {
  it("balanceFix 补齐未闭合括号与引号", () => {
    expect(balanceFix('{"a":[1,2')).toBe('{"a":[1,2]}');
    expect(tryParseJson(balanceFix('{"a":"x'))).toEqual({ a: "x" });
  });

  it("parseLooseArgs 不吃字符串内部的等号", () => {
    const got = parseLooseArgs('code: "int x = 1; int y = 2;" path: "a.cpp"');
    expect(got.code).toBe("int x = 1; int y = 2;");
    expect(got.path).toBe("a.cpp");
  });

  it("parseLooseArgs 支持 number / bool / null", () => {
    expect(parseLooseArgs("maxResults: 20, deep: true, x: null")).toEqual({
      maxResults: 20,
      deep: true,
      x: null,
    });
  });
});
