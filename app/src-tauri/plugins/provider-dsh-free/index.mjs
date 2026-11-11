// provider-dsh-free · DSH 免费大模型 Provider（官方内置插件）
//
// 【安全红线】本插件**绝不调用任何系统命令**（无 child_process.spawn / exec），
//   只做纯数据交互：HTTP fetch 到本机 DSH 免费网关（默认 http://127.0.0.1:8787/v1）。
//   遵守 docs/plugin-contract.md §4：JSON-RPC 2.0 over stdio（NDJSON 单行帧）。
//
// 内置配置（官方默认）：
//   - base_url = http://127.0.0.1:8787/v1   （本机 DSH 免费网关，匿名免 Key）
//   - api_key  = dsh-free                    （占位 Key，网关当前不校验；仍随请求携带以兼容未来校验）
//   可用环境变量覆盖：DSH_FREE_BASE_URL / DSH_FREE_API_KEY
//
// 方法：
//   - listModels   → GET /v1/models，返回免费模型池完整列表
//   - chatStream   → POST /v1/chat/completions（stream=true，SSE），
//                    把网关增量块转发为 delta 帧，终态 done 必达
//
// 网关契约（free-gateway.js，v1.0.0）：
//   GET  /v1/models             → { object:"list", data:[{ id, object:"model", created, owned_by, name, description, inputModalities }] }
//   POST /v1/chat/completions   → SSE：每帧 `data: {json}\n\n`，chunk = { choices:[{ index:0, delta:{content?|reasoning_content?|tool_calls?}, finish_reason:null|"stop"|"length"|"tool_calls" }] }；
//                                 结束帧 finish_reason 非 null，最后一行 `data: [DONE]\n\n`。
//
// 协议帧（契约 §4.2-4.4）：
//   请求     { jsonrpc:"2.0", id, method, params }
//   增量帧   { jsonrpc:"2.0", id, method:"chatStream", params:{ delta } }
//   终态帧   { jsonrpc:"2.0", id, method:"chatStream", params:{ done:true, result, finishReason } }
//   错误帧   { jsonrpc:"2.0", id, error:{ code, message, data } }
import readline from "readline";

const BASE_URL = (process.env.DSH_FREE_BASE_URL || "http://127.0.0.1:8787/v1").replace(/\/+$/, "");
const API_KEY = process.env.DSH_FREE_API_KEY || "dsh-free";
const DEFAULT_MODEL = process.env.DSH_FREE_MODEL || "auto"; // auto = 网关自动选

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

// 错误帧（终态）
function sendError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

// 统一请求头：带内置 api_key（Bearer），兼容未来网关校验；对匿名网关无副作用。
function headers(json = false) {
  const h = { Authorization: `Bearer ${API_KEY}` };
  if (json) h["Content-Type"] = "application/json";
  return h;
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
      const res = await fetch(`${BASE_URL}/models`, { headers: headers() });
      if (!res.ok) {
        sendError(id, -32000, `DSH 免费网关返回 HTTP ${res.status}`, { base: BASE_URL });
        return;
      }
      const data = await res.json();
      const models = (data.data || []).map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        description: m.description ?? null,
        ownedBy: m.owned_by ?? null,
      }));
      send({ jsonrpc: "2.0", id, result: { models, base: BASE_URL } });
    } catch (e) {
      sendError(id, -32001, `无法连接 DSH 免费网关（${BASE_URL}）：${e.message}`, {
        hint: "请确认本机 DSH 免费网关已启动（默认 127.0.0.1:8787），或检查 DSH_FREE_BASE_URL",
      });
    }
    return;
  }

  // ---- chatStream（契约 §4.3 流式）----
  if (method === "chatStream") {
    const p = params || {};
    const model = p.model || DEFAULT_MODEL;
    const messages = Array.isArray(p.messages) ? p.messages : [];
    const options = p.options || {};
    try {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          temperature: options.temperature,
          max_tokens: options.maxTokens ?? options.max_tokens,
        }),
      });
      if (!res.ok || !res.body) {
        sendError(id, -32000, `DSH 免费网关返回 HTTP ${res.status}`, { model });
        return;
      }

      // 网关响应为 SSE：`data: {json}\n\n`，末尾 `data: [DONE]\n\n`
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let fullText = "";
      let finishReason = "stop";
      let terminated = false; // 已收到 finish_reason 非 null，继续读到 [DONE] 再发终态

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
        let idx;
        // 按行切分 SSE 事件
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "").trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          if (!line.startsWith("data:")) continue; // 忽略 event:/id:/retry: 等
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            terminated = true; // 网关明确结束，即使未带 finish_reason
            break;
          }
          let chunk;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
          const delta = choice?.delta || {};
          // 增量文本：content 优先；该帧仅含 reasoning_content 时也转发（让推理过程可见）
          const content = typeof delta.content === "string" ? delta.content : "";
          const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
          const text = content || reasoning;
          if (text) {
            fullText += content; // fullText 只聚合正文，不混入推理
            send({
              jsonrpc: "2.0",
              id,
              method: "chatStream",
              params: { delta: text },
            });
          }
          // 终态标记：finish_reason 非 null
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
            terminated = true;
          }
        }
        if (terminated) break;
      }
      // 终态帧（必达）
      doneFrame();
    } catch (e) {
      sendError(id, -32001, `DSH 免费网关调用失败：${e.message}`, { model });
    }
    return;
  }

  // ---- 未知方法 ----
  sendError(id, -32601, `未知方法：${method}`, { methods: ["handshake", "listModels", "chatStream"] });
});

// 插件进程不应因 stdin 关闭而立即退出（宿主可能复用）；保持事件循环存活。
process.stdin.resume();
