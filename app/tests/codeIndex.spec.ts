// P1-1 代码结构索引单测：C++ 函数 / 类 / 全局 / 头文件，HTML id / 函数 / 事件，以及定位与提示
import { describe, expect, it } from "vitest";
import {
  buildSymbolBlock,
  extractSymbolName,
  findSymbol,
  indexCpp,
  indexHtml,
  symbolAtLine,
} from "../src/stores/codeIndex";
import { parseCompilerOutput } from "../src/stores/diagnostics";

const CPP = `#include <iostream>
#include <windows.h>

struct Counter {
  int value = 0;
  void reset() {
    value = 0;
  }
};

static int g_total = 0;

int main() {
  Counter c;
  c.reset();
  std::cout << c.value << std::endl;
  return 0;
}

LRESULT CALLBACK WndProc(HWND hWnd, UINT msg, WPARAM w, LPARAM l) {
  switch (msg) {
    case WM_CREATE:
      return 0;
    default:
      return DefWindowProc(hWnd, msg, w, l);
  }
}
`;

const HTML = `<!doctype html>
<html>
<body>
  <input id="todo-input" />
  <ul id="todo-list"></ul>
  <button onclick="addTodo()">添加</button>
  <script>
    const items = [];
    function render() {
      document.getElementById("todo-list").innerHTML = "";
    }
    const addTodo = () => {
      document.getElementById("todo-input").value = "";
      render();
    };
    document.getElementById("todo-input").addEventListener("input", () => {});
  </script>
</body>
</html>
`;

describe("indexCpp · C++ 结构理解", () => {
  const index = indexCpp(CPP);

  it("提取 include", () => {
    expect(index.includes).toContain("iostream");
    expect(index.includes).toContain("windows.h");
  });

  it("识别函数（main / WndProc / 类内方法）", () => {
    const names = index.functions.map((f) => f.name);
    expect(names).toContain("main");
    expect(names).toContain("WndProc");
    expect(names).toContain("reset");
    // 控制流关键字与函数调用不得误判为函数
    expect(names).not.toContain("if");
    expect(names).not.toContain("switch");
    expect(names).not.toContain("DefWindowProc");
  });

  it("识别类与全局变量", () => {
    expect(index.classes.map((c) => c.name)).toContain("Counter");
    expect(index.globals.map((g) => g.name)).toContain("g_total");
  });

  it("函数行号范围覆盖函数体", () => {
    const main = index.functions.find((f) => f.name === "main")!;
    expect(main.line).toBe(13);
    expect(main.endLine).toBe(18);
    const reset = index.functions.find((f) => f.name === "reset")!;
    expect(reset.endLine).toBeGreaterThan(reset.line);
  });

  it("symbolAtLine 定位报错行所属函数", () => {
    expect(symbolAtLine(index, 14)?.name).toBe("main");
    expect(symbolAtLine(index, 7)?.name).toBe("reset");
    // 类成员声明行由所在类型兜住
    expect(symbolAtLine(index, 4)?.name).toBe("Counter");
  });

  it("findSymbol 精确 / 模糊查找", () => {
    expect(findSymbol(index, "Counter")?.kind).toBe("struct");
    expect(findSymbol(index, "g_total")?.kind).toBe("global");
    expect(findSymbol(index, "WndProc")?.kind).toBe("function");
    expect(findSymbol(index, "不存在的符号")).toBeNull();
  });
});

describe("indexHtml · H5 结构理解", () => {
  const index = indexHtml(HTML);

  it("提取节点 id", () => {
    expect(index.ids.map((s) => s.name)).toEqual(
      expect.arrayContaining(["todo-input", "todo-list"]),
    );
  });

  it("识别 function 与箭头函数", () => {
    const names = index.functions.map((f) => f.name);
    expect(names).toContain("render");
    expect(names).toContain("addTodo");
  });

  it("识别事件监听（内联 onclick + addEventListener）", () => {
    const events = index.listeners.map((l) => l.name);
    expect(events).toContain("click");
    expect(events).toContain("input");
  });

  it("箭头函数块范围可定位", () => {
    const addTodo = index.functions.find((f) => f.name === "addTodo")!;
    expect(addTodo.endLine).toBeGreaterThan(addTodo.line);
    expect(symbolAtLine(index, addTodo.line + 1)?.name).toBe("addTodo");
  });
});

describe("buildSymbolBlock · 给模型的符号上下文", () => {
  it("报错行落在函数内时给出函数 + 其它函数", () => {
    const index = indexCpp(CPP);
    const block = buildSymbolBlock(index, { line: 16 });
    expect(block).toContain("main");
    expect(block).toContain("文件内其它函数");
  });

  it("未声明标识符提示：本文件有定义 / 无定义分别给不同结论", () => {
    const index = indexCpp(CPP);
    const diags = parseCompilerOutput(
      [
        "src/main.cpp:16:3: error: 'Counter' was not declared in this scope",
        "src/main.cpp:17:3: error: 'missingFn' was not declared in this scope",
      ].join("\n"),
    );
    const block = buildSymbolBlock(index, { line: 16, diagnostics: diags });
    expect(block).toContain("Counter");
    expect(block).toContain("本文件第");
    expect(block).toContain("missingFn");
    expect(block).toContain("本文件未找到定义");
  });

  it("缺头文件提示只在未 include 时出现", () => {
    const index = indexCpp(CPP);
    const diags = parseCompilerOutput(
      "src/main.cpp:1:10: fatal error: foo/bar.h: No such file or directory",
    );
    const block = buildSymbolBlock(index, { diagnostics: diags });
    expect(block).toContain("foo/bar.h");
    expect(block).toContain("未 include");
    const withWin = parseCompilerOutput(
      "src/main.cpp:1:10: fatal error: windows.h: No such file or directory",
    );
    expect(buildSymbolBlock(index, { diagnostics: withWin })).toBe("");
  });

  it("提取链接符号名", () => {
    expect(extractSymbolName("undefined reference to `WinMain@16'")).toContain("WinMain");
    expect(extractSymbolName("'Foo::bar()' was not declared in this scope")).toBe("bar");
  });

  it("无可用信息时返回空串", () => {
    const empty = indexCpp("");
    expect(buildSymbolBlock(empty, {})).toBe("");
  });
});
