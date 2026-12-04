import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';
import { createStore } from '../src/store.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const tmpDir = join(__dir, '.tmp-eval');
let pass = 0, fail = 0;
async function scenario(name, fn) {
  try { await fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

await rm(tmpDir, { recursive: true, force: true });
await mkdir(tmpDir, { recursive: true });
await writeFile(join(tmpDir, 'index.html'), '<!doctype html><html><body>hi</body></html>\n', 'utf8');

const store = createStore(join(tmpDir, '.data'), { cwd: tmpDir });

// Scenario 1: simple read turn ends with stop
await scenario('S1 简单问答：无工具调用直接结束', async () => {
  const model = createModel({ backend: 'mock', script: [{ text: 'hello there', toolCalls: [] }] });
  const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store });
  const sess = await k.createSession('s1');
  const r = await k.runTurn(sess, 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.stopReason, 'stop');
  assert.equal(r.text, 'hello there');
  assert.equal(r.toolCalls, 0);
});

// Scenario 2: tool call then final
await scenario('S2 工具调用后收口：fs_read -> finish', async () => {
  const model = createModel({ backend: 'mock', script: [
    { text: '', toolCalls: [{ name: 'fs_read', input: { path: 'index.html' } }] },
    { text: 'done reading', toolCalls: [] },
  ] });
  const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store });
  const sess = await k.createSession('s2');
  const r = await k.runTurn(sess, 'read file');
  assert.equal(r.ok, true);
  assert.ok(r.toolCalls >= 1);
});

// Scenario 3: repeated identical calls complete without crashing
await scenario('S3 重复调用不崩溃：同参连续 3 次正常完成', async () => {
  const model = createModel({ backend: 'mock', script: [
    { text: '', toolCalls: [{ name: 'fs_read', input: { path: 'index.html' } }] },
    { text: '', toolCalls: [{ name: 'fs_read', input: { path: 'index.html' } }] },
    { text: '', toolCalls: [{ name: 'fs_read', input: { path: 'index.html' } }] },
    { text: 'stopped', toolCalls: [] },
  ] });
  const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store });
  const sess = await k.createSession('s3');
  const r = await k.runTurn(sess, 'loop');
  assert.equal(r.ok, true);
  assert.ok(r.toolCalls >= 3);
});

// Scenario 4: plan mode produces a plan without execution
await scenario('S4 计划模式：plan() 存储 lastPlan', async () => {
  const model = createModel({ backend: 'mock', script: [{ text: 'plan: step1, step2', toolCalls: [] }] });
  const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store, planMode: true });
  const sess = await k.createSession('s4');
  const r = await k.plan(sess, 'do something');
  assert.equal(r.ok, true);
  assert.ok(sess.lastPlan && sess.lastPlan.includes('plan'));
  assert.equal(sess.planApproved, false);
  const ap = k.approvePlan(sess);
  assert.equal(ap.ok, true);
  assert.equal(sess.planApproved, true);
});

// Scenario 5: audit record persisted
await scenario('S5 审计落盘：readAudit 可读', async () => {
  const model = createModel({ backend: 'mock', script: [{ text: 'audited', toolCalls: [] }] });
  const k = await FusionKernel.create({ model, workspace: tmpDir, dataDir: join(tmpDir, '.data'), store });
  const sess = await k.createSession('s5');
  const r = await k.runTurn(sess, 'audit me');
  const turnId = r.events.find(e => e.event === 'turn.start')?.payload?.turnId;
  const audit = await k.readAudit(turnId);
  assert.ok(audit);
  assert.equal(audit.turnId, turnId);
});

// Scenario 6: multi-model routing usage
await scenario('S6 多模型路由：usage 聚合', async () => {
  const m = createModel({
    backend: 'mock',
    routing: { simple: { backend: 'mock' }, complex: { backend: 'mock' }, threshold: 10 },
  });
  await m.complete({ messages: [{ role: 'user', content: 'hi' }] });
  const u = m.usage();
  assert.equal(u.calls, 1);
  assert.ok(typeof m.cost() === 'number');
  assert.ok(u.input >= 0 && u.output >= 0);
});

await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exitCode = 1;
