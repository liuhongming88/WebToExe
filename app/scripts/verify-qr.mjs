// 二维码可扫性验证（第一半：出图）
//
// 用**产品里真实内置**的 app/public/mobile/qrcode.min.js 生成二维码，
// 分别按三种真实场景的 URL 出图，供 verify-qr.py 用独立解码器回读比对：
//   1) 局域网直连        http://192.168.x.x:8787/...
//   2) Tailscale 跨网    http://100.x.x.x:8787/...
//   3) Cloudflare 隧道   https://xxx.trycloudflare.com/...
// 只有编码器出图 + 独立解码器回读一致，才能证明"手机相机扫得出来"。

import vm from "node:vm";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// 内置库是给浏览器用的 UMD 脚本（挂全局），这里用 vm 在全局上下文里执行取回工厂函数。
vm.runInThisContext(readFileSync(join(import.meta.dirname, "..", "public", "mobile", "qrcode.min.js"), "utf8"));
const qrcode = globalThis.qrcode;
if (typeof qrcode !== "function") {
  throw new Error("内置二维码库未能加载：qrcode 不是函数");
}

const outDir = process.argv[2] || join(process.cwd(), ".qr-verify");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const cases = [
  {
    name: "lan",
    url: "http://192.168.1.23:8787/v1/mobile/index.html?pair=A1B2C3D4",
  },
  {
    name: "tailscale",
    url: "http://100.101.102.103:8787/v1/mobile/index.html?pair=DEADBEEF",
  },
  {
    name: "tunnel",
    url: "https://brave-cat-tries-again.trycloudflare.com/v1/mobile/index.html?pair=C0FFEE11",
  },
];

const manifest = [];
for (const c of cases) {
  const qr = qrcode(0, "M");
  qr.addData(c.url);
  qr.make();
  const dataUrl = qr.createDataURL(6, 16);
  const b64 = dataUrl.split(",")[1];
  const file = join(outDir, `${c.name}.gif`);
  writeFileSync(file, Buffer.from(b64, "base64"));
  manifest.push({ name: c.name, file, expected: c.url });
  console.log(`generated ${c.name}: ${qr.getModuleCount()}x${qr.getModuleCount()} modules`);
}

writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log("manifest written:", join(outDir, "manifest.json"));
