// provider-web-rpa · 网页 RPA 白嫖通道（内置插件）
//
// 【说明】本插件是宿主内置插件（runtime = "builtin"），真正执行由宿主 RPA 分支驱动：
//   宿主拿到 chatStream 请求后，调用嵌入式网页 AI（web-chat Webview）→
//   web_ai_bridge.js 的 askBrain() 代发问题 → 监听 web-ai-brain-reply 事件回传纯文本回复。
//   因此本进程不会真的被拉起；本入口只是契约要求的合法 entry，并提供
//   标准 JSON-RPC over stdio 握手协议作为兜底（万一被外部直接 spawn 也能握手）。
//
// 协议：docs/plugin-contract.md §4（NDJSON 单行帧，stdin=请求 / stdout=响应）。
import readline from "readline";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "handshake") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contractVersion: "0.1.0",
        runtime: "builtin",
        methods: ["listModels", "chatStream"],
      },
    });
  } else if (msg.method === "listModels") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { models: [{ id: "web-rpa", name: "网页 RPA（白嫖）" }] },
    });
  } else {
    // chatStream 等真正由宿主 builtin 分支执行；此处仅兜底声明。
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "builtin 插件由宿主执行，请通过宿主调用" },
    });
  }
});
