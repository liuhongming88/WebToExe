// 端到端：HTTP 入口的人机交互链路（起真进程，用真 HTTP，不 mock 传输）
// 覆盖：问题挂起 -> 平台取走 -> 平台回答 -> 原请求带着答复返回；以及没人答时超时按跳过。
// 运行：node test/http-interact.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const root = join(__dir, '..');
const PORT = 7899;
const BASE = `http://127.0.0.1:${PORT}`;

const child = spawn(process.execPath, ['server.mjs', '--port', String(PORT), '--backend', 'mock', '--no-store', '--interact-timeout', '2'], {
  cwd: root,
  stdio: 'ignore',
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitHealthy(ms = 8000) {
  const until = Date.now() + ms;
  for (;;) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return await r.json(); } catch { /* 还没起来 */ }
    if (Date.now() > until) throw new Error('server 没起来');
    await sleep(120);
  }
}
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

console.log('\n=== fusion-core http 交互链路 ===\n');

try {
  await waitHealthy();

  await test('交互链路：问题挂起 -> 取走 -> 回答 -> 原请求返回答复', async () => {
    // 这个请求会一直挂着，直到有人回答
    const turnPromise = fetch(`${BASE}/v1/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'user_ask', input: { question: '用 A 还是 B？', options: ['A', 'B'] } }),
    }).then(r => r.json());

    // 平台侧轮询取问题
    let pending = [];
    for (let i = 0; i < 40; i++) {
      const r = await (await fetch(`${BASE}/v1/interaction/pending`)).json();
      pending = r.pending || [];
      if (pending.length) break;
      await sleep(50);
    }
    assert.equal(pending.length, 1, `应挂起 1 条，实际 ${pending.length}`);
    assert.equal(pending[0].kind, 'ask');
    assert.equal(pending[0].payload.question, '用 A 还是 B？');
    assert.ok(pending[0].ttlMs > 0);

    // 平台侧回答
    const ans = await (await fetch(`${BASE}/v1/interaction/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pending[0].id, reply: '选 A' }),
    })).json();
    assert.equal(ans.ok, true, ans.error);

    const result = await turnPromise;
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.outcome, 'answered');
    assert.ok(result.value.text.includes('选 A'), `应把答复带回，实际: ${result.value.text}`);

    // 答完之后队列要清空
    const after = await (await fetch(`${BASE}/v1/interaction/pending`)).json();
    assert.equal((after.pending || []).length, 0);
  });

  await test('交互链路：没人回答则超时按跳过，不让回合永远挂着', async () => {
    const turnPromise = fetch(`${BASE}/v1/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'user_confirm', input: { operation: '删除临时目录' } }),
    }).then(r => r.json());

    await sleep(300);
    const pending = (await (await fetch(`${BASE}/v1/interaction/pending`)).json()).pending || [];
    assert.ok(pending.length >= 1, '应有一条待答请求');

    const result = await turnPromise;   // 等超时
    assert.equal(result.ok, true, '超时不是崩溃，应正常返回"跳过"');
    assert.equal(result.value.outcome, 'skipped', `应判为跳过，实际: ${JSON.stringify(result.value).slice(0, 120)}`);
    assert.ok(result.value.text.includes('未回应'), `提示要说明没人答，实际: ${result.value.text}`);
  });

  await test('交互链路：回答一个不存在的 id 要报 404 而不是静默成功', async () => {
    const r = await fetch(`${BASE}/v1/interaction/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'nope', reply: 'x' }),
    });
    assert.equal(r.status, 404);
  });
} finally {
  child.kill();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
// fetch 默认 keep-alive，会留住 socket 让进程不退出，这里显式结束
process.exit(fail ? 1 : 0);
