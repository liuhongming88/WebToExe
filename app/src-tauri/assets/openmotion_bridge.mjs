#!/usr/bin/env node
/**
 * WebToExeLhm ⇄ OpenMotion MCP 桥
 *
 * 平台 MCP Hub 只会 spawn 一个 stdio 子进程做 JSON-RPC；而 OpenMotion 的 MCP
 * 端点是 Streamable HTTP（http://127.0.0.1:4173/mcp）。这个桥把 stdio 侧的标准
 * MCP 请求转发到 HTTP 侧，让三方 MCP 服务不用改代码就能挂进平台工具池。
 *
 * 用法：node openmotion_bridge.mjs <httpEndpoint>
 * 设计约束：
 * - 零依赖（只用内置 fetch / readline），不引第三方包，不给安装包增重；
 * - 进程内完成一次握手（initialize + notifications/initialized）拿到 mcp-session-id；
 * - initialize 本地应答（含能力声明），tools/list、tools/call 等业务请求原样转发；
 * - 任何失败都以 JSON-RPC error 返回，不 crash、不写脏 stdout。
 */
const DEFAULT_URL = "http://127.0.0.1:4173/mcp";
const PROTOCOL_VERSION = "2025-06-18";

const endpoint = process.argv[2] || process.env.OPENMOTION_MCP_URL || DEFAULT_URL;
let sessionId = "";
let nextId = 100000;

function headers() {
  const h = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) h["mcp-session-id"] = sessionId;
  return h;
}

/** 从 SSE 文本里取出与 targetId 对应的响应对象。 */
function pickFromSse(text, targetId) {
  let matched = null;
  let last = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const obj = JSON.parse(payload);
      last = obj;
      if (targetId != null && obj && obj.id === targetId) matched = obj;
    } catch {
      /* 忽略非 JSON 的 data 行 */
    }
  }
  return matched ?? last;
}

/** 发一条 JSON-RPC 到 HTTP 端点，返回响应对象（通知类可能为 null）。 */
async function rpc(msg) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(msg),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  const text = await res.text();
  if (!res.ok && !text) {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32603, message: `HTTP ${res.status} from ${endpoint}` },
    };
  }
  if (ctype.includes("text/event-stream")) return pickFromSse(text, msg.id);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: { code: -32700, message: "上游返回了非 JSON 内容" },
    };
  }
}

let handshake = null;
/** 懒握手：首次业务请求前，向 HTTP 侧 initialize 并通知 initialized。 */
function ensureHandshake() {
  if (!handshake) {
    handshake = (async () => {
      await rpc({
        jsonrpc: "2.0",
        id: nextId++,
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "webtoexe-lhm", version: "9.1" },
        },
      });
      await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch(() => {
      handshake = null;
    });
  }
  return handshake;
}

function write(obj) {
  if (!obj) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/** 本地应答：initialize / ping。 */
function localAnswer(msg) {
  if (msg.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "openmotion", version: "bridge" },
      },
    };
  }
  if (msg.method === "ping") return { jsonrpc: "2.0", id: msg.id, result: {} };
  return null;
}

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  // 通知（无 id）不回包
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === "notifications/initialized") return;
    return;
  }
  const local = localAnswer(msg);
  if (local) {
    write(local);
    return;
  }
  try {
    await ensureHandshake();
    const res = await rpc(msg);
    if (res) {
      if (res.id == null) res.id = msg.id;
      write(res);
    } else {
      write({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: "上游未返回结果（OpenMotion 服务可能未启动）" },
      });
    }
  } catch (e) {
    write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: `桥接失败：${e && e.message ? e.message : String(e)}` },
    });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "无法解析请求 JSON" } });
      continue;
    }
    void handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("uncaughtException", (e) => {
  write({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `桥异常：${e.message}` } });
});
