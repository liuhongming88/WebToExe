// 自测：不依赖任何外部模型/网络，全用 mock 后端跑通。
// 覆盖：回合循环、工具权限门（allow/deny/ask）、工具结果回灌、技能路由、
//       提示分节与预算、上下文压缩、子代理、持久 KV、事件轨迹。
// 运行：node test/smoke.mjs

import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';
import { PromptComposer } from '../src/prompt.mjs';
import { SkillRouter } from '../src/skills.mjs';
import { StateStore, DiskStore } from '../src/memory.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const tmpDir = join(__dir, '.tmp');
let pass = 0, fail = 0;

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  ${name}\n        ${e.message}`);
  }
}

function makeKernel({ script, skills = null, onAsk } = {}) {
  const model = createModel({ backend: 'mock', script });
  return FusionKernel.create({ model, skills, onAsk, workspace: tmpDir, builtinTools: true, dataDir: undefined });
}

console.log('\n=== fusion-core smoke ===\n');

await rm(tmpDir, { recursive: true, force: true });
await mkdir(tmpDir, { recursive: true });

// 1. 基础回合
await test('基础回合：无工具调用也能产出答复', async () => {
  const k = await makeKernel();
  const s = await k.createSession({ meta: { platform: 'test' } });
  const r = await k.runTurn(s, '你好，介绍一下你自己');
  assert.equal(r.ok, true);
  assert.ok(r.text.includes('mock'), `期望 mock 答复，实际: ${r.text}`);
  assert.equal(r.steps, 1);
  assert.equal(s.memory.messages.at(-1).role, 'assistant');
});

// 2. 工具调用 + 权限门 allow
await test('工具调用：allow 工具被真实执行并回灌', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_list', input: { dir: '.' } }] },
      { text: '目录已列出。' },
    ],
  });
  const s = await k.createSession({});
  const r = await k.runTurn(s, '看看当前目录有什么');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.toolCalls, 1);
  assert.equal(r.steps, 2);
  assert.equal(r.text, '目录已列出。');

  const toolMsg = s.memory.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg, '应有 tool 结果消息');
  assert.ok(toolMsg.content.includes('items'), '工具结果应含目录项');
});

// 3. 权限门 deny：未注册工具
await test('权限门：未注册工具被拒且不崩', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'rm_rf_everything', input: { path: '/' } }] },
      { text: '那个工具不存在，作罢。' },
    ],
  });
  const s = await k.createSession({});
  const r = await k.runTurn(s, '删库跑路');
  assert.equal(r.ok, true);
  const toolMsg = s.memory.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg.content.includes('权限拒绝'), `应含拒绝原因，实际: ${toolMsg.content.slice(0, 80)}`);

  const auditDenied = k.tools.audit(10).find(a => a.name === 'rm_rf_everything');
  assert.equal(auditDenied.ok, false);
  assert.equal(auditDenied.decision, 'deny');
});

// 4. 权限门 ask：无授权回调 = 拒绝；有回调 = 放行
await test('权限门：ask 无授权默认拒绝', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_write', input: { path: 'a.txt', content: 'hi' } }] },
      { text: '没权限写，先停。' },
    ],
  });
  const s = await k.createSession({});
  await k.runTurn(s, '写个文件');
  const toolMsg = s.memory.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg.content.includes('未授权'), `应提示未授权，实际: ${toolMsg.content.slice(0, 80)}`);
});

await test('权限门：ask 有授权则放行并落盘', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_write', input: { path: 'out/hello.txt', content: 'written by fusion-core' } }] },
      { text: '已写入。' },
    ],
    onAsk: async () => true,
  });
  const s = await k.createSession({});
  const r = await k.runTurn(s, '写个文件');
  assert.equal(r.ok, true);
  const { readFile } = await import('node:fs/promises');
  const written = await readFile(join(tmpDir, 'out/hello.txt'), 'utf8');
  assert.equal(written, 'written by fusion-core');
});

// 5. 路径越界拦截（含跨盘符这个真实漏洞）
await test('工具沙箱：跨盘符 / UNC / 相对越界全部拦截', async () => {
  const k = await makeKernel();
  const cases = [
    { name: 'fs_read', input: { path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' }, why: '跨盘符绝对路径' },
    { name: 'fs_read', input: { path: '../../etc/passwd' }, why: '相对越界' },
    { name: 'fs_read', input: { path: '\\\\server\\share\\secret.txt' }, why: 'UNC 路径' },
    { name: 'fs_list', input: { dir: 'D:\\' }, why: '其他盘符根' },
  ];
  for (const c of cases) {
    const r = await k.tools.call(c.name, c.input);
    assert.equal(r.ok, false, `${c.why} 应被拒，实际放行`);
    assert.ok(/越界|禁止/.test(r.error), `${c.why} 的错误信息应说明越界，实际: ${r.error}`);
  }
  // 工作区内必须仍可用，不能因为收紧就废掉
  const inside = await k.tools.call('fs_list', { dir: '.' });
  assert.equal(inside.ok, true, '工作区内读取不应受影响');
});

// 6. 步数上限
await test('步数上限：无限工具调用会被截停', async () => {
  const k = await makeKernel({
    script: Array.from({ length: 20 }, () => ({ toolCalls: [{ name: 'fs_list', input: { dir: '.' } }] })),
  });
  const s = await k.createSession({});
  const r = await k.runTurn(s, '一直列目录', { maxSteps: 3 });
  assert.equal(r.steps, 3);
  assert.equal(r.stopReason, 'max_steps');
  assert.equal(r.ok, true);
});

// 7. 提示分节与预算
await test('提示组装：分节 + 预算裁剪', async () => {
  const c = new PromptComposer({ identity: '我是测试身份', maxChars: 1200 });
  const out = await c.compose({
    rules: 'R'.repeat(300),
    skills: 'S'.repeat(300),
    task: 'T'.repeat(300),
    memory: 'M'.repeat(300),
    context: 'C'.repeat(300),
    toolsNote: 'X'.repeat(300),
  });
  assert.ok(out.sections.length >= 4, `节数过少: ${out.sections.length}`);
  assert.ok(out.totalChars <= 1200, `超预算: ${out.totalChars}`);
  assert.ok(out.system.includes('测试身份'));
  assert.ok(out.sections.some(s => s.id === 'identity' || s.id === 'rules'));
});

// 8. 技能路由（先测内核自带库，再测外部索引兼容）
await test('技能路由：自带技能库命中且正文可读', async () => {
  const idx = join(__dir, '..', 'skills', 'index.json');
  const { existsSync } = await import('node:fs');
  if (!existsSync(idx)) { console.log('        (自带技能库不存在，跳过)'); return; }
  const r = new SkillRouter({ indexPath: idx });
  await r.load();
  assert.ok(r.count >= 40, `技能数偏少: ${r.count}`);

  const hit = r.match('做一个 PPT 幻灯片演示文稿', { limit: 3 });
  assert.ok(hit.length > 0, '应命中 PPT 相关技能');
  assert.ok(hit.every(h => h.binding !== 'vendor-bound'), '不应返回 vendor-bound 技能');

  const body = await r.readBody(hit[0].id);
  assert.ok(body === null || body.length > 0, 'readBody 应返回正文或 null');
  assert.ok(body, `自带库应能读到正文: ${hit[0].id}`);
});

await test('技能路由：兼容外部索引格式', async () => {
  const idx = join(__dir, '..', '..', '..', 'docs', 'agent-fusion', 'fused', 'skills-index.json');
  const { existsSync } = await import('node:fs');
  if (!existsSync(idx)) { console.log('        (外部索引不存在，跳过)'); return; }
  const r = new SkillRouter({ indexPath: idx });
  await r.load();
  assert.ok(r.count > 50, `技能数偏少: ${r.count}`);
  const hit = r.match('生成 Word 文档', { limit: 2 });
  assert.ok(hit.length > 0);
});

// 9. 上下文压缩
await test('上下文压缩：保留近轮并摘要早轮', async () => {
  const k = await makeKernel();
  const s = await k.createSession({});
  for (let i = 0; i < 12; i++) {
    s.memory.addUser(`第 ${i} 轮问题 ` + 'x'.repeat(200));
    s.memory.addAssistant(`第 ${i} 轮回答 ` + 'y'.repeat(200));
  }
  const r = await k.compact(s, { keepRecent: 4 });
  assert.equal(r.summarized, true);
  assert.ok(s.memory.messages.length <= 5, `压缩后应 <=5 条，实际 ${s.memory.messages.length}`);
  assert.ok(s.memory.messages[0].content.includes('摘要'));
});

// 10. 子代理
await test('子代理：spawn 跑完并返回结果', async () => {
  const k = await makeKernel({ script: [{ text: '子代理完成' }] });
  const out = await k.agents.spawn('explorer', '看看目录');
  assert.equal(out.ok, true);
  assert.ok(JSON.stringify(out.result).includes('子代理完成'));
  assert.equal(k.agents.list().length, 3, '内置应有 3 种类型');
});

// 11. 状态与持久 KV
await test('记忆：StateStore + DiskStore 落盘可回读', async () => {
  const st = new StateStore();
  st.set('k', 1, { ns: 'a' });
  assert.equal(st.get('k', { ns: 'a' }), 1);
  assert.deepEqual(st.keys({ ns: 'a' }), ['k']);

  const file = join(tmpDir, 'kv.json');
  const ds = new DiskStore(file);
  await ds.set('proj', { name: 'WebToExe' });
  await ds.flush();
  const ds2 = new DiskStore(file);
  const v = await ds2.get('proj');
  assert.equal(v.name, 'WebToExe');
});

// 12. 事件轨迹
await test('事件轨迹：回合事件齐全', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_list', input: { dir: '.' } }] },
      { text: 'done' },
    ],
  });
  const s = await k.createSession({});
  const r = await k.runTurn(s, '跑一下');

  const names = r.events.map(e => e.event);
  for (const must of ['turn.start', 'prompt.compose', 'model.complete', 'tool.check', 'tool.call', 'turn.step', 'turn.complete']) {
    assert.ok(names.includes(must), `缺事件: ${must}`);
  }
  assert.ok(names.includes('hook.tool.pre'), '应触发工具前置钩子');
});

// 13. services() 对外 API 面
await test('services()：契约方法齐全', async () => {
  const k = await makeKernel();
  const svc = k.services();
  for (const name of ['session.start', 'turn.run', 'prompt.compose', 'model.complete', 'model.classify', 'tool.check', 'tool.call', 'tool.list', 'agent.spawn', 'agent.list', 'state.set']) {
    assert.equal(typeof svc[name], 'function', `缺服务: ${name}`);
  }
  const s = await svc['session.start']({ meta: { platform: 'svc-test' } });
  const r = await svc['turn.run'](s, 'hello via services');
  assert.equal(r.ok, true);
});

// 14. 未知事件降级不崩
await test('事件总线：未知事件返回 handled=false', async () => {
  const k = await makeKernel();
  const r = await k.bus.emit('some.unknown.event', { a: 1 });
  assert.equal(r.handled, false);
  assert.equal(r.errors.length, 0);
});

// 16. 同会话并发必须串行（否则记忆交错写坏）
await test('并发：同一会话两个回合自动排队不交错', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_list', input: { dir: '.' } }] },
      { text: '第一条答完' },
      { text: '第二条答完' },
    ],
  });
  const s = await k.createSession({});
  // 故意同时发起，不 await 第一个
  const p1 = k.runTurn(s, '第一个问题');
  const p2 = k.runTurn(s, '第二个问题');
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  // 记忆顺序必须是：user1 → assistant(tool_calls) → tool → assistant1 → user2 → assistant2
  const roles = s.memory.messages.map(m => m.role + (m.tool_calls ? '+tc' : ''));
  assert.deepEqual(roles, ['user', 'assistant+tc', 'tool', 'assistant', 'user', 'assistant'],
    `记忆顺序错乱: ${roles.join(' > ')}`);

  assert.equal(s.memory.messages.at(-1).content, '第二条答完');
});

// 15. 中止
await test('回合中止：abort 后 stopReason=aborted', async () => {
  const k = await makeKernel({
    script: Array.from({ length: 30 }, () => ({ toolCalls: [{ name: 'fs_list', input: { dir: '.' } }] })),
  });
  const s = await k.createSession({});
  // 用 onEvent 在第 2 步精确触发中止，测的是机制而不是竞速
  let aborted = false;
  const p = k.runTurn(s, '一直跑', {
    maxSteps: 30,
    onEvent: (rec) => {
      if (!aborted && rec.event === 'turn.step' && rec.payload.step >= 2) {
        aborted = true;
        k.abortTurn(s);
      }
    },
  });
  const r = await p;
  assert.equal(aborted, true, '未触发中止');
  assert.equal(r.stopReason, 'aborted', `实际 stopReason=${r.stopReason}`);
});

await rm(tmpDir, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exitCode = 1;
