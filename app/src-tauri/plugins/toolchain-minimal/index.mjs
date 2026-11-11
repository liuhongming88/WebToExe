// toolchain-minimal · 最小 Toolchain 示例（官方示例插件）
//
// 【安全红线】本插件**绝不调用任何系统命令**（无 child_process.spawn / exec），
//   只做纯数据交互：getCompileArgs 返回结构化编译参数（声明意图）。
//   遵守 docs/plugin-contract.md §4：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。
//
// 方法：
//   - getCompileArgs → 入参 { target }（如 "cpp17"），返回结构化编译参数
//
// 返回（契约 §toolchain）：
//   { std, optLevel, staticLink, extraArgs }
//   字段全部可选，缺省走宿主兜底；插件只声明意图，**绝不拼命令行**
//   （命令行组装在宿主 orchestrator::build_args_from_spec）。
import readline from "readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

rl.on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg || {};

  if (method === "handshake") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contractVersion: "0.1.0",
        runtime: "node",
        methods: ["getCompileArgs"],
      },
    });
    return;
  }

  if (method === "getCompileArgs") {
    // 仅声明意图：覆盖宿主默认 -std 与优化级别；其余字段（如 extraArgs）可留缺省走宿主兜底。
    // target 透传：插件可针对不同 target 返回不同参数，此处演示统一返回 c++20。
    send({
      jsonrpc: "2.0",
      id,
      result: {
        std: "c++20",
        optLevel: "O2",
        staticLink: true,
        extraArgs: ["-finput-charset=UTF-8", "-fexec-charset=UTF-8"],
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法：${method}` } });
});

process.stdin.resume();
