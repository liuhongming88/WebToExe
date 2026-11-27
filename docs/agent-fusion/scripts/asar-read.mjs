// asar 归档只读解析器：列出/提取文件，不写改原包
// 用法：node asar-read.mjs <asar路径> list [过滤正则]
//      node asar-read.mjs <asar路径> extract <输出目录> [过滤正则]
import fs from 'node:fs';
import path from 'node:path';

const [asarPath, cmd, arg3, arg4] = process.argv.slice(2);
if (!asarPath || !cmd) {
  console.error('usage: node asar-read.mjs <asar> list|extract [outDir] [regex]');
  process.exit(1);
}

const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(24);
fs.readSync(fd, head, 0, 24, 0);
// 实测布局：[0]=4 [4]=headerPicklePayload [8]=innerPayload [12]=stringSize [16..]=JSON
const payloadSize = head.readUInt32LE(4);
const jsonSize = head.readUInt32LE(12);
const JSON_OFFSET = 16;
const jsonBuf = Buffer.alloc(jsonSize);
fs.readSync(fd, jsonBuf, 0, jsonSize, JSON_OFFSET);
const header = JSON.parse(jsonBuf.toString('utf8'));
const dataStart = 8 + payloadSize;

// 结构：{files:{name:{files?..., size, offset}}}，offset 为字符串时表示链接
const files = [];
(function walk(node, prefix) {
  for (const [name, meta] of Object.entries(node.files || {})) {
    const rel = prefix ? prefix + '/' + name : name;
    if (meta.files) walk(meta, rel);
    else if (typeof meta.offset === 'string') files.push({ rel, size: 0, link: meta.link });
    else files.push({ rel, size: meta.size, offset: Number(meta.offset) + dataStart });
  }
})(header, '');

const filter = cmd === 'list' ? (arg3 ? new RegExp(arg3, 'i') : null) : (arg4 ? new RegExp(arg4, 'i') : null);
const hits = filter ? files.filter(f => filter.test(f.rel)) : files;

if (cmd === 'list') {
  console.log(`total files: ${files.length}, matched: ${hits.length}`);
  hits.sort((a, b) => b.size - a.size)
      .slice(0, Number(process.env.LIMIT || 60))
      .forEach(f => console.log(`${String(f.size).padStart(9)}  ${f.rel}`));
} else {
  const outDir = path.resolve(arg3 || './asar-out');
  for (const f of hits) {
    const dest = path.join(outDir, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (f.link) { try { fs.symlinkSync(f.link, dest); } catch {} continue; }
    const buf = Buffer.alloc(f.size);
    fs.readSync(fd, buf, 0, f.size, f.offset);
    fs.writeFileSync(dest, buf);
  }
  console.log(`extracted ${hits.length} files -> ${outDir}`);
}
fs.closeSync(fd);
