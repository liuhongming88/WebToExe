// CDP 通用 evaluate。用法: node cdp-eval.mjs <wsUrl> <jsExpr>
import WebSocket from "ws";
const [wsUrl, expr] = process.argv.slice(2);
if (!wsUrl || !expr) { console.error("用法: node cdp-eval.mjs <wsUrl> <jsExpr>"); process.exit(2); }
const ws = new WebSocket(wsUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } });
ws.on("open", async () => {
  try {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    console.log(JSON.stringify(r.result));
  } catch (e) { console.error("[ERR]", e.message); }
  ws.close(); process.exit(0);
});
ws.on("error", (e) => { console.error("[WS-ERR]", e.message); process.exit(1); });
