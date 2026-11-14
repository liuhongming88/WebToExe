// 冒烟测试：spawn web-tool-toolknit/index.mjs，NDJSON 交互验证握手/prompt/openTool 安全校验
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginEntry = path.resolve(here, "../src-tauri/plugins/web-tool-toolknit/index.mjs");
const child = spawn(process.execPath, [pluginEntry], { stdio: ["pipe", "pipe", "inherit"] });
let buf = "";
let idSeq = 1;
const pending = new Map();
let failed = false;
const fail = (m) => { console.error("❌ " + m); failed = true; };

function call(method, params = {}) {
  const id = idSeq++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

child.stdout.on("data", (d) => {
  buf += d;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});

const timer = setTimeout(() => { fail("超时：插件未响应"); child.kill(); process.exit(1); }, 8000);

const hs = await call("handshake");
if (hs.result?.runtime === "node" && hs.result?.methods?.includes("get_system_prompt") && hs.result?.methods?.includes("openTool")) {
  console.log("✅ handshake runtime=node + [get_system_prompt, openTool]");
} else fail("handshake 异常: " + JSON.stringify(hs));

const gp = await call("get_system_prompt");
const prompt = gp.result?.systemPrompt || "";
if (prompt.includes("ToolKnit") && prompt.includes("openTool") && prompt.includes("pdf-to-word")) {
  console.log(`✅ get_system_prompt ${prompt.length} 字符，含 ToolKnit/openTool/pdf-to-word`);
} else fail("get_system_prompt 缺失: " + prompt.slice(0, 120));

const bad = await call("openTool", { url: "https://evil.com/x" });
if (bad.result?.opened === false) console.log("✅ openTool 拒绝非 toolknit 域名");
else fail("openTool 应拒绝 evil.com: " + JSON.stringify(bad.result));

const nonurl = await call("openTool", { url: "not-a-url" });
if (nonurl.result?.opened === false) console.log("✅ openTool 拒绝非 URL");
else fail("openTool 应拒绝非 URL: " + JSON.stringify(nonurl.result));

const unk = await call("nope");
if (unk.error?.code === -32601) console.log("✅ 未知方法返回 -32601");
else fail("未知方法应 -32601: " + JSON.stringify(unk));

clearTimeout(timer);
child.kill();
console.log(failed ? "❌ 有失败" : "🎉 toolknit 插件冒烟测试 5/5 通过");
process.exit(failed ? 1 : 0);
