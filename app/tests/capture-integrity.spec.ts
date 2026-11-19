// @vitest-environment jsdom
// 抓取完整性闸门单元测试（web_ai_bridge._verify）。
// 真机 11-20 00:42 现场：豆包长代码块抓回 5.2 KB，首行是 `exp floor ceil round pi e\n";`、
// 通篇没有 #include，却被判「完整」送去编译 → 语法预检必挂 → 白烧一轮编译 + 一次打回。
// 这里用真实残片样本锁死行为：残片必须被拦下并转「复制」兜底，完整代码必须照常放行。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const BRIDGE_SRC = readFileSync(
  resolve(process.cwd(), "src-tauri/scripts/web_ai_bridge.js"),
  "utf8",
);

interface VerifyApi {
  completeness: (code: string) => string | null;
  validate: (code: string) => { ok: boolean; reason: string };
  truncated: (reason: string) => boolean;
}

function loadVerify(): VerifyApi {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: () => Promise.resolve(),
  };
  new Function(BRIDGE_SRC)();
  const api = (window as unknown as Record<string, any>).__WTE_BRIDGE__?._verify;
  if (!api) throw new Error("桥接未暴露 _verify 测试入口");
  return api as VerifyApi;
}

/** 真机落盘残片（497 B，抓取把 #include 与文件头一起吞了） */
const TRUNCATED = `exp floor ceil round pi e\\n";
    std::cout << "Enter expression: ";

    while (std::getline(std::cin, line)) {
        if (line == "quit" || line == "exit") break;
        if (line.empty()) continue;

        try {
            double result = calc.evaluate(line);
            std::cout << "Result: " << result << "\\n";
        } catch (const std::exception& e) {
            std::cout << "Error: " << e.what() << "\\n";
        }
    }
    return 0;
}
${"int helper(int x) { return x + 1; }\n".repeat(30)}`;

/** 正常完整 C++ 单文件 */
const COMPLETE = `#include <iostream>
#include <string>
int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        std::cout << "echo: " << line << "\\n";
    }
    return 0;
}
${"int helper(int x) { return x + 1; }\n".repeat(30)}`;

describe("抓取完整性闸门", () => {
  const api = loadVerify();

  it("残片（无 #include）必须被 validate 拦下", () => {
    const r = api.validate(TRUNCATED);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("#include");
  });

  it("残片（无 #include）必须被 completeness 拦下", () => {
    const issue = api.completeness(TRUNCATED);
    expect(issue).toBeTruthy();
  });

  it("完整代码必须放行（不能被新闸门误伤）", () => {
    expect(api.validate(COMPLETE).ok).toBe(true);
    expect(api.completeness(COMPLETE)).toBeNull();
  });

  it("短片段（<800 字）不做 #include 强制，交给上层合并逻辑", () => {
    const frag = "int main() { return 0; }";
    expect(api.validate(frag).ok).toBe(true);
  });

  it("只有「源头残缺」类原因才转复制兜底，结构性缺失仍走缝合", () => {
    expect(api.truncated("C++ 整份代码里没有任何 #include（抓取被截断或尖括号被吞）")).toBe(true);
    expect(api.truncated("C++ 开头不是代码起始行（抓到的是中段残片，缺 #include/声明头）")).toBe(true);
    expect(api.truncated("C++ 缺少 main() 函数（未写完整）")).toBe(false);
    expect(api.truncated("</html> 未闭合")).toBe(false);
  });
});
