// CDP 注入：切开发者模式（写 localStorage + 刷新）。
// 用法: node cdp-devmode.mjs <wsUrl> [query]
import WebSocket from "ws";

const wsUrl = process.argv[2];
const query = process.argv[3] || "";
if (!wsUrl) {
  console.error("用法: node cdp-devmode.mjs <wsUrl> [query]");
  process.exit(2);
}
const ws = new WebSocket(wsUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0;
const pending = new Map();
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
ws.on("message", (data) => {
  const m = JSON.parse(data.toString());
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
});
ws.on("open", async () => {
  try {
    // 1) 写 localStorage 切开发者模式（startMode=dev 是启动模式记忆；__wte_devmode 是 devmode store 持久化）
    const set = await send("Runtime.evaluate", {
      expression: `(() => { try { localStorage.setItem('webtoexe.startMode','dev'); localStorage.setItem('__wte_devmode','1'); return 'SET startMode=' + localStorage.getItem('webtoexe.startMode') + ' devmode=' + localStorage.getItem('__wte_devmode'); } catch(e){ return 'ERR:' + e.message; } })()`,
      returnByValue: true,
    });
    console.log("[set]", JSON.stringify(set.result));
    // 2) 刷新使 devmode store 读 localStorage
    await send("Page.reload", { ignoreCache: true });
    console.log("[reload] 已刷新，等待页面重建...");
  } catch (e) {
    console.error("[ERR]", e.message);
  }
  // 等待刷新完成 + Vue 挂载
  setTimeout(() => process.exit(0), 4000);
});
ws.on("error", (e) => {
  console.error("[WS-ERR]", e.message);
  process.exit(1);
});
