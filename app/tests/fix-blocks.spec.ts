// 自举修复补丁解析的真值表单测：路径规范化安全基线 + 代码块提取 + 源码路径猜测。
// 这些是把 AI 回复落到磁盘前的最后一道前端关卡，必须逐组合断言。
import { describe, expect, it } from "vitest";
import {
  parseFixBlocks,
  normalizePatchPath,
} from "../src/utils/fixBlocks";
import { guessSourcePaths } from "../src/stores/bootstrap";

describe("normalizePatchPath 安全基线", () => {
  const ok: Array<[string, string]> = [
    ["src-tauri/src/commands/ingest.rs", "src-tauri/src/commands/ingest.rs"],
    ["src\\stores\\agent.ts", "src/stores/agent.ts"],
    ["./src/a.ts", "src/a.ts"],
    ["  src/a.ts  ", "src/a.ts"],
    ["src/components/X.vue", "src/components/X.vue"],
  ];
  for (const [input, want] of ok) {
    it(`合法 ${JSON.stringify(input)} → ${want}`, () => {
      expect(normalizePatchPath(input)).toBe(want);
    });
  }
  const bad: string[] = [
    "",
    "   ",
    "/abs/path.rs",
    "C:\\x.rs",
    "D:/WebUI编译器/app/src/a.ts",
    "../escape.rs",
    "src/../x.rs",
    "src/./a.ts",
    "src/",
    "src//a.ts",
    "a/../../b.rs",
  ];
  for (const input of bad) {
    it(`非法 ${JSON.stringify(input)} → null`, () => {
      expect(normalizePatchPath(input)).toBeNull();
    });
  }
});

describe("parseFixBlocks 代码块提取", () => {
  it("rust 块：首行 // filename= 标注被剥离，内容完整", () => {
    const text = [
      "根因：缺少分号。",
      "```rust",
      "// filename=src-tauri/src/commands/ingest.rs",
      "fn main() {",
      "    println!(\"hi\");",
      "}",
      "```",
    ].join("\n");
    const blocks = parseFixBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].path).toBe("src-tauri/src/commands/ingest.rs");
    expect(blocks[0].lang).toBe("rust");
    expect(blocks[0].content).toBe('fn main() {\n    println!("hi");\n}\n');
    expect(blocks[0].content).not.toContain("filename=");
  });

  it("ts 块：围栏信息串里带路径", () => {
    const text = "```ts src/stores/agent.ts\nexport const x = 1;\n```";
    const blocks = parseFixBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].path).toBe("src/stores/agent.ts");
    expect(blocks[0].lang).toBe("ts");
    expect(blocks[0].content).toBe("export const x = 1;\n");
  });

  it("围栏信息串 filename= 形式", () => {
    const text = "```rust filename=src-tauri/src/lib.rs\nmod bootstrap;\n```";
    expect(parseFixBlocks(text)[0].path).toBe("src-tauri/src/lib.rs");
  });

  it("typescript 别名归一为 ts", () => {
    const text = "```typescript\n// file=src/a.ts\nlet a = 1;\n```";
    const b = parseFixBlocks(text);
    expect(b[0].lang).toBe("ts");
    expect(b[0].path).toBe("src/a.ts");
  });

  it("无文件名标注的块跳过", () => {
    const text = "```rust\nfn main() {}\n```";
    expect(parseFixBlocks(text)).toHaveLength(0);
  });

  it("非 rust/ts 围栏（bash/log）忽略", () => {
    const text = "```bash\n// filename=src/a.ts\necho hi\n```";
    expect(parseFixBlocks(text)).toHaveLength(0);
  });

  it("绝对路径 / 越界路径文件名跳过", () => {
    const text = [
      "```rust",
      "// filename=/etc/passwd",
      "x",
      "```",
      "```ts",
      "// filename=../escape.ts",
      "y",
      "```",
    ].join("\n");
    expect(parseFixBlocks(text)).toHaveLength(0);
  });

  it("同路径多次出现后者覆盖前者", () => {
    const text = [
      "```rust",
      "// filename=src/a.rs",
      "old",
      "```",
      "```rust",
      "// filename=src/a.rs",
      "new",
      "```",
    ].join("\n");
    const b = parseFixBlocks(text);
    expect(b).toHaveLength(1);
    expect(b[0].content).toBe("new\n");
  });

  it("多文件块各自独立", () => {
    const text = [
      "```rust",
      "// filename=src-tauri/src/a.rs",
      "a",
      "```",
      "```ts",
      "// filename=src/b.ts",
      "b",
      "```",
    ].join("\n");
    const b = parseFixBlocks(text);
    expect(b.map((x) => x.path)).toEqual(["src-tauri/src/a.rs", "src/b.ts"]);
  });

  it("未闭合围栏丢弃余下内容", () => {
    const text = "```rust\n// filename=src/a.rs\nfn main() {";
    expect(parseFixBlocks(text)).toHaveLength(0);
  });

  it("空输入返回空数组", () => {
    expect(parseFixBlocks("")).toEqual([]);
    expect(parseFixBlocks("没有任何代码块的纯文本")).toEqual([]);
  });
});

describe("guessSourcePaths 报错路径猜测", () => {
  it("从编译报错里提取 src-tauri 相对路径", () => {
    const text = "error[E0425]: src-tauri/src/commands/ingest.rs:12:5 cannot find value";
    expect(guessSourcePaths(text)).toEqual(["src-tauri/src/commands/ingest.rs"]);
  });

  it("Windows 反斜杠路径归一", () => {
    const text = "at src\\stores\\agent.ts:88:13";
    expect(guessSourcePaths(text)).toEqual(["src/stores/agent.ts"]);
  });

  it("多路径去重（裸 src/*.rs 映射到 src-tauri）", () => {
    const text = "src/a.rs:1 error\nsrc/a.rs:2 error\nsrc/b.ts:3 error";
    expect(guessSourcePaths(text)).toEqual(["src-tauri/src/a.rs", "src/b.ts"]);
  });

  it("Rust 报错相对 src-tauri 的裸 src/*.rs 补前缀", () => {
    const text = "error[E0425]: cannot find value --> src\\commands\\project.rs:12:5";
    expect(guessSourcePaths(text)).toEqual(["src-tauri/src/commands/project.rs"]);
  });

  it("已是 src-tauri/ 前缀的 .rs 不重复加前缀", () => {
    const text = "--> src-tauri/src/commands/project.rs:12:5";
    expect(guessSourcePaths(text)).toEqual(["src-tauri/src/commands/project.rs"]);
  });

  it("前端 src/*.ts 不误加 src-tauri 前缀", () => {
    const text = "src/stores/agent.ts:88:13 error";
    expect(guessSourcePaths(text)).toEqual(["src/stores/agent.ts"]);
  });

  it("无源码路径返回空", () => {
    expect(guessSourcePaths("PROJECT_NOT_SELECTED 尚未选择目录")).toEqual([]);
  });
});