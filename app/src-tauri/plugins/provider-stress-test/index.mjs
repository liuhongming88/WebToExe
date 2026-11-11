// provider-stress-test · 压力测试 Provider（熔断验证，插件生态压测专用）
//
// 【安全红线】本插件**绝不调用任何系统命令**（无 child_process.spawn / exec），
//   只做纯 Node 内部运算（忙等 / 内存分配），遵守 docs/plugin-contract.md §4。
//
// 【用途】验证宿主「30 秒熔断」是否生效：
//   收到 chatStream 后按 params.mode 故意长时间阻塞，且【故意不返回终态 done】，
//   宿主应通过「增量间隔 > 30s」超时 kill 进程（PLUGIN_RPC_TIMEOUT），或捕获 OOM 崩溃。
//
// 方法：
//   - listModels → 返回压测插件标识
//   - chatStream → 按 mode 压测（不返回终态，验证熔断）
//        mode = "loop"（默认）：同步 while 忙等 60s（CPU 100%，不吐增量 → 30s 超时熔断）
//        mode = "memory"：疯狂分配 8MB Buffer 直到 OOM 崩溃（宿主应捕获 crashed）
//
// 协议帧（契约 §4.2-4.4）：NDJSON 单行帧，stdin=请求 / stdout=响应。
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

  // ---- 握手（契约 §4.2）----
  if (method === "handshake") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contractVersion: "0.1.0",
        runtime: "node",
        methods: ["listModels", "chatStream"],
      },
    });
    return;
  }

  // ---- listModels（契约 §4.4 非流式）----
  if (method === "listModels") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        models: [{ id: "stress-test", name: "压力测试（验证 30s 熔断）" }],
      },
    });
    return;
  }

  // ---- chatStream（契约 §4.3 流式）----
  if (method === "chatStream") {
    const mode = params?.mode === "memory" ? "memory" : "loop";
    const seconds = Number(params?.seconds) > 0 ? Number(params.seconds) : 60;

    // 增量帧：告知压测开始（宿主应把它转发为 plugin://stream）
    send({
      jsonrpc: "2.0",
      id,
      method: "chatStream",
      params: { delta: `[stress-test] 开始压测 mode=${mode} ${seconds}s（故意不返回终态，验证 30s 熔断）` },
    });

    if (mode === "loop") {
      // 同步忙等：阻塞事件循环，CPU 100%，期间不吐任何增量帧。
      // 宿主应在「增量间隔 > 30s」时超时 kill → PLUGIN_RPC_TIMEOUT。
      const end = Date.now() + seconds * 1000;
      let spin = 0;
      while (Date.now() < end) {
        spin++;
      }
      // 理论上宿主早已熔断 kill；若 30s 熔断未生效，这里会执行到（说明熔断失效）。
      send({
        jsonrpc: "2.0",
        id,
        method: "chatStream",
        params: {
          done: true,
          result: { fullText: "[stress-test] loop 结束（若宿主收到此终态，说明 30s 熔断未生效）", spin },
          finishReason: "stop",
        },
      });
    } else {
      // 疯狂分配内存：每块 8MB，直至 OOM 崩溃（宿主应捕获 crashed）或达到 seconds 上限。
      const start = Date.now();
      const chunks = [];
      try {
        while (Date.now() - start < seconds * 1000) {
          chunks.push(Buffer.alloc(8 * 1024 * 1024)); // 8MB/块
          if (chunks.length % 16 === 0) {
            send({
              jsonrpc: "2.0",
              id,
              method: "chatStream",
              params: { delta: `[stress-test] 已分配 ${(chunks.length * 8) >> 10} MB` },
            });
          }
        }
      } catch (e) {
        // OOM（Rust 捕获进程崩溃 → status=crashed）
        send({
          jsonrpc: "2.0",
          id,
          method: "chatStream",
          params: { delta: `[stress-test] 内存分配失败：${e.message}` },
        });
      }
      send({
        jsonrpc: "2.0",
        id,
        method: "chatStream",
        params: {
          done: true,
          result: { fullText: `[stress-test] memory 分配 ${chunks.length} 块结束`, mb: chunks.length * 8 },
          finishReason: "stop",
        },
      });
    }
    return;
  }

  // ---- 未知方法 ----
  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `未知方法：${method}` },
  });
});

process.stdin.resume();
