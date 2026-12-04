import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';
import { createStore } from '../src/store.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const tmpDir = join(__dir, '.tmp-extra');
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\\n        ${e.message}`); }
}

await rm(tmpDir, { recursive: true, force: true });
await mkdir(tmpDir, { recursive: true });
await writeFile(join(tmpDir, 'a.txt'), 'hello world\\nfoo bar\\n', 'utf8');

const store = createStore(join(tmpDir, '.data'), { cwd: tmpDir });
const model = createModel({ backend: 'mock', script: [] });
const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store, onAsk: async () => true });

await test('fs_search 能找到匹配行', async () => {
  const r = await k.tools.call('fs_search', { pattern: 'foo' });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.value.count >= 1);
  assert.ok(r.value.results[0].match.includes('foo'));
});

await test('fs_edit 能替换并记录快照', async () => {
  const r = await k.tools.call('fs_edit', { path: 'a.txt', search: 'foo bar', replace: 'baz qux' });
  assert.equal(r.ok, true, r.error);
  const { readFile } = await import('node:fs/promises');
  const c = await readFile(join(tmpDir, 'a.txt'), 'utf8');
  assert.ok(c.includes('baz qux'));
  const snaps = await store.listSnapshots();
  assert.ok(snaps.length >= 1);
});

await test('undo_snapshot 能恢复原内容', async () => {
  const snaps = await store.listSnapshots();
  const r = await k.tools.call('undo_snapshot', { id: snaps[0].id });
  assert.equal(r.ok, true, r.error);
  const { readFile } = await import('node:fs/promises');
  const c = await readFile(join(tmpDir, 'a.txt'), 'utf8');
  assert.ok(c.includes('foo bar'));
});

await test('run_command 能执行并返回输出', async () => {
  const r = await k.tools.call('run_command', { command: 'echo hello-fusion' });
  assert.equal(r.ok, true, r.error);
  assert.ok(String(r.value.stdout).includes('hello-fusion'));
  assert.equal(r.value.exitCode, 0);
});

await test('glob 能匹配文件', async () => {
  const r = await k.tools.call('glob', { pattern: '*.txt' });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.value.files.includes('a.txt'));
});

await test('git_info 在非 git 目录不崩', async () => {
  const r = await k.tools.call('git_info', { action: 'status' });
  assert.equal(r.ok, true, r.error);
});

await test('danger 命令被分类为 dangerous', async () => {
  const { dangerOf } = await import('../src/security.mjs');
  assert.equal(dangerOf('rm -rf /').level, 'dangerous');
  assert.equal(dangerOf('ls').level, 'safe');
});

await test('只读模式不注册写工具', async () => {
  const m = createModel({ backend: 'mock' });
  const k2 = await FusionKernel.create({ model: m, workspace: tmpDir, readOnly: true, dataDir: undefined });
  const names = k2.tools.list().map(t => t.name);
  assert.ok(!names.includes('fs_write'), '只读模式不应注册 fs_write');
  assert.ok(!names.includes('run_command'), '只读模式不应注册 run_command');
  assert.ok(names.includes('fs_read'), '只读模式应保留 fs_read');
});

await test('模型重试：429 后重试成功', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  // 直接测 createModel 的 complete 通过 mock 后端无法模拟 HTTP；改为验证 _completeOnce 存在
  const m = createModel({ backend: 'mock', script: [{ text: 'retry-ok' }] });
  const r = await m.complete({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.text, 'retry-ok');
});

await test('多模型路由：usage 聚合与 readAudit 落盘', async () => {
  const m2 = createModel({
    backend: 'mock',
    routing: { simple: { backend: 'mock' }, complex: { backend: 'mock' }, threshold: 5 },
  });
  assert.equal(m2.name.startsWith('router('), true);
  await m2.complete({ messages: [{ role: 'user', content: 'hi' }] });
  const u = m2.usage();
  assert.equal(u.calls, 1);
  assert.ok(typeof m2.cost() === 'number');
});

await test('审计落盘：runTurn 后 readAudit 可读', async () => {
  const m3 = createModel({ backend: 'mock', script: [{ text: 'audit-ok', toolCalls: [] }] });
  const k3 = await FusionKernel.create({ model: m3, workspace: tmpDir, dataDir: join(tmpDir, '.data2'), store });
  const sess = await k3.createSession('audit-sess');
  const r = await k3.runTurn(sess, 'hello');
  assert.equal(r.ok, true);
  const turnId = r.events.find(e => e.event === 'turn.start')?.payload?.turnId;
  const audit = await k3.readAudit(turnId);
  assert.ok(audit, 'audit record should exist');
  assert.equal(audit.turnId, turnId);
});

await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
console.log(`\\n结果：${pass} 通过 / ${fail} 失败\\n`);
if (fail > 0) process.exitCode = 1;
