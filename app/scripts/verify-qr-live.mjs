// 二维码可扫性验证（实战版）：从**真实网关配对页**里取出待编码的地址，
// 用同款内置库出图，再交给独立解码器回读。这样证明的不是"库能用"，
// 而是"你此刻在面板上打开的那个二维码，扫出来就是能连的地址"。
//
// 用法：node verify-qr-live.mjs <配对页URL> <输出目录>

import vm from "node:vm";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pageUrl = process.argv[2];
const outDir = process.argv[3] || join(process.env.TEMP || ".", "qr-live");
if (!pageUrl) {
  throw new Error("用法：node verify-qr-live.mjs <配对页URL> <输出目录>");
}

vm.runInThisContext(readFileSync(join(here, "..", "public", "mobile", "qrcode.min.js"), "utf8"));
const qrcode = globalThis.qrcode;

const html = await fetch(pageUrl).then((r) => {
  if (!r.ok) throw new Error(`配对页返回 HTTP ${r.status}`);
  return r.text();
});

// 配对页里的写法：qr.addData('https://…')
const match = html.match(/qr\.addData\(['"]([^'"]+)['"]\)/);
if (!match) throw new Error("配对页里没有找到 qr.addData(...)，页面结构可能变了");
const target = match[1];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const qr = qrcode(0, "M");
qr.addData(target);
qr.make();
const b64 = qr.createDataURL(6, 16).split(",")[1];
const file = join(outDir, "live.gif");
writeFileSync(file, Buffer.from(b64, "base64"));
writeFileSync(
  join(outDir, "manifest.json"),
  JSON.stringify([{ name: "live-page", file, expected: target }], null, 2),
);

console.log(`页面二维码目标地址：${target}`);
console.log(`已出图：${file}（${qr.getModuleCount()}x${qr.getModuleCount()} 模块）`);
