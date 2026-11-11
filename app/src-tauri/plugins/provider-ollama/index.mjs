// provider-ollama · 本地大模型 Ollama Provider（官方示例插件）
//
// 【安全红线】本插件**绝不调用任何系统命令**（无 child_process.spawn / exec），
//   只做纯数据交互：HTTP fetch 到本机 Ollama（默认 http://127.0.0.1:11434）。
//   遵守 docs/plugin-contract.md §4：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。
//
// 方法：
//   - listModels   → GET /api/tags，返回本机已拉取的模型列表
//   - chatStream   → POST /api/chat，把 Ollama 流式增量转发为 delta 帧
//
// 协议帧（契约 §4.2-4.4）：
//   请求     { jsonrpc:"2.0", id, method, params }
//   增量帧   { jsonrpc:"2.0", id, method:"chatStream", params:{ delta } }
//   终态帧   { jsonrpc:"2.0", id, method:"chatStream", params:{ done:true, result, finishReason } }
//   错误帧   { jsonrpc:"2.0", id, error:{ code, message, data } }
import readline from "readline";

const OLLAMA_BASE = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen2.5:7b";

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

// 错误帧（终态）
function sendError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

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
    try {
      const res = await fetch(`${OLLAMA_BASE}/api/tags`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        sendError(id, -32000, `Ollama 返回 HTTP ${res.status}`, { base: OLLAMA_BASE });
        return;
      }
      const data = await res.json();
      const models = (data.models || []).map((m) => ({
        id: m.name,
        name: m.name,
        size: m.size ?? null,
        modifiedAt: m.modified_at ?? null,
      }));
      send({ jsonrpc: "2.0", id, result: { models, base: OLLAMA_BASE } });
    } catch (e) {
      sendError(id, -32001, `无法连接 Ollama（${OLLAMA_BASE}）：${e.message}`, {
        hint: "请确认本机 Ollama 已启动（默认 11434 端口）",
      });
    }
    return;
  }

  // ---- chatStream（契约 §4.3 流式）----
  if (method === "chatStream") {
    const p = params || {};
    const model = p.model || OLLAMA_MODEL;
    const messages = Array.isArray(p.messages) ? p.messages : [];
    try {
      const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          options: p.options || {},
        }),
      });
      if (!res.ok || !res.body) {
        sendError(id, -32000, `Ollama 返回 HTTP ${res.status}`, { model });
        return;
      }

      // Ollama 流式响应为 NDJSON（每行一个 JSON 对象）
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let fullText = "";
      let finishReason = "stop";
      const doneFrame = () => {
        send({
          jsonrpc: "2.0",
          id,
          method: "chatStream",
          params: {
            done: true,
            result: { fullText, model },
            finishReason,
          },
        });
      };

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        // 按行切分 NDJSON
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let chunk;
          try {
            chunk = JSON.parse(line);
          } catch {
            continue;
          }
          const delta = chunk?.message?.content || "";
          if (delta) {
            fullText += delta;
            // 增量帧：逐段转发
            send({
              jsonrpc: "2.0",
              id,
              method: "chatStream",
              params: { delta },
            });
          }
          if (chunk?.done) {
            finishReason = chunk.done_reason || finishReason;
          }
        }
      }
      // 终态帧（必达）
      doneFrame();
    } catch (e) {
      sendError(id, -32001, `Ollama 调用失败：${e.message}`, { model });
    }
    return;
  }

  // ---- 未知方法 ----
  sendError(id, -32601, `未知方法：${method}`, { methods: ["handshake", "listModels", "chatStream"] });
});

// 插件进程不应因 stdin 关闭而立即退出（宿主可能复用）；保持事件循环存活。
process.stdin.resume();
