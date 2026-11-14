// 问题③ · 手机遥控 H5 回环 E2E：模拟手机客户端 → 桌面网关（wte_ws_serve）。
// 流程：取配对 token → WS 握手 hello → auth → task:start @Coder → 收 task_ack/stream/done。
// 用法：node wte-e2e-phone.mjs <port>
const port = process.argv[2] || "8791";
const base = `http://127.0.0.1:${port}`;
const WS_URL = `ws://127.0.0.1:${port}/v1/ws`;

function frame(type, payload, id) {
  return JSON.stringify({ v: 1, type, id: id || "c" + Math.random().toString(36).slice(2, 8), ts: Math.floor(Date.now() / 1000), payload: payload || {} });
}

async function getPairToken() {
  const r = await fetch(`${base}/v1/multimodal/pair`);
  if (!r.ok) throw new Error(`pair 接口失败 HTTP ${r.status}`);
  const j = await r.json();
  return j.token || (j.url ? new URL(j.url).searchParams.get("pair") : null);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const token = await getPairToken();
  if (!token) throw new Error("未取到配对 token");
  console.log(`[E2E] 配对 token: ${token.slice(0, 8)}…（${token.length} 字符）`);

  const ws = new WebSocket(WS_URL);
  const frames = [];
  let streamText = "";
  let doneFrame = null;
  let ackFrame = null;

  await new Promise((resolve, reject) => {
    ws.onopen = () => {
      console.log("[E2E] WS 已连接，发送 hello…");
      ws.send(frame("hello", { minV: 1, maxV: 1, client: "wte-mobile-e2e", capabilities: ["task"] }));
    };
    ws.onerror = (e) => reject(new Error("WS 错误：" + (e.message || "unknown")));
    ws.onclose = () => console.log("[E2E] WS 关闭");
    ws.onmessage = (ev) => {
      let f;
      try { f = JSON.parse(ev.data); } catch { console.log("[E2E] 非 JSON 帧:", String(ev.data).slice(0, 80)); return; }
      frames.push(f);
      console.log(`[E2E] ← ${f.type}${f.payload?.status ? "(" + f.payload.status + ")" : ""}${f.payload?.cmd ? " cmd=" + f.payload.cmd : ""}`);
      switch (f.type) {
        case "hello":
          console.log("[E2E] 收到 hello ack（server=" + f.payload.server + "），发送 auth…");
          ws.send(frame("auth", { token }));
          break;
        case "auth_result":
          if (f.payload && f.payload.ok) {
            console.log("[E2E] ✅ 配对成功 sessionId=" + f.payload.sessionId + "，发送 task:start @Coder…");
            ws.send(frame("task", { cmd: "task:start", prompt: "写个 Hello World", employee: "Coder" }));
          } else {
            console.log("[E2E] ❌ 配对失败", JSON.stringify(f.payload));
            ws.close(); reject(new Error("auth_result 失败"));
          }
          break;
        case "task_ack":
          ackFrame = f;
          break;
        case "stream":
          if (f.payload && typeof f.payload.chunk === "string") streamText += f.payload.chunk;
          break;
        case "done":
          doneFrame = f;
          console.log("[E2E] 收到 done：", JSON.stringify(f.payload).slice(0, 200));
          ws.close();
          resolve();
          break;
        case "error":
          console.log("[E2E] 收到 error:", f.payload?.code, f.payload?.message);
          break;
      }
    };
    setTimeout(() => reject(new Error("E2E 超时 30s")), 30000);
  });

  // ---- 断言 ----
  const ok = [];
  const fail = [];
  const check = (name, cond) => { (cond ? ok : fail).push(name); console.log(`[E2E] ${cond ? "✅" : "❌"} ${name}`); };

  check("收到 task_ack（任务已受理）", !!ackFrame && !!ackFrame.payload?.taskId);
  check("收到 stream（编译日志回推）", streamText.length > 0);
  check("stream 含 [SYS] 收到 @Coder 指令", /@Coder/.test(streamText));
  check("stream 含 [BUILD] g++ 编译命令", /\[BUILD\].*g\+\+/.test(streamText));
  check("收到 done", !!doneFrame);
  check("done.status=completed", doneFrame?.payload?.status === "completed");
  check("done 含产物 hello.exe", /hello\.exe/.test(JSON.stringify(doneFrame?.payload)));

  console.log("\n===== 回环 E2E 结果 =====");
  console.log("✅ 通过 " + ok.length + " 项 | ❌ 失败 " + fail.length + " 项");
  console.log("---- 收件箱帧类型 ----");
  console.log(frames.map((f) => f.type).join(" → "));
  console.log("---- 流式日志（截取） ----");
  console.log(streamText.slice(0, 600));
  if (fail.length) process.exit(1);
  process.exit(0);
}

main().catch((e) => { console.error("[E2E] 异常:", e.message); process.exit(1); });
