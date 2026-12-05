// 自测：不依赖任何外部模型/网络，全用 mock 后端跑通。
// 覆盖：回合循环、工具权限门（allow/deny/ask）、工具结果回灌、技能路由、
//       提示分节与预算、上下文压缩、子代理、持久 KV、事件轨迹。
// 运行：node test/smoke.mjs

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';
import { PromptComposer } from '../src/prompt.mjs';
import { SkillRouter } from '../src/skills.mjs';
import { StateStore, DiskStore } from '../src/memory.mjs';
import { InteractionHub, OUTCOME, KIND, describeOutcome } from '../src/interaction.mjs';
import { MessageCursor, INGEST } from '../src/stream.mjs';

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
    // Windows 设备路径：`\\?\C:\...` 会绕过普通盘符判定，必须单独拒
    { name: 'fs_read', input: { path: '\\\\?\\C:\\Windows\\win.ini' }, why: '设备路径' },
    // 正斜杠绝对路径：规范化后仍是盘符绝对路径
    { name: 'fs_read', input: { path: 'C:/Windows/win.ini' }, why: '正斜杠跨盘符' },
    // 盘符相对路径（C:foo）：不按「相对工作区」解释
    { name: 'fs_read', input: { path: 'C:Windows\\win.ini' }, why: '盘符相对路径' },
    // 混合分隔符穿越
    { name: 'fs_read', input: { path: 'src\\..\\..\\..\\etc\\passwd' }, why: '混合分隔符越界' },
    // 纯 ..
    { name: 'fs_read', input: { path: '..' }, why: '父目录' },
  ];
  for (const c of cases) {
    const r = await k.tools.call(c.name, c.input);
    assert.equal(r.ok, false, `${c.why} 应被拒，实际放行`);
    assert.ok(/越界|禁止|不能为空/.test(r.error), `${c.why} 的错误信息应说明拒绝原因，实际: ${r.error}`);
  }
  // 工作区内必须仍可用，不能因为收紧就废掉
  const inside = await k.tools.call('fs_list', { dir: '.' });
  assert.equal(inside.ok, true, '工作区内读取不应受影响');
  // 规范化后仍在工作区的路径（a/../b）不应被误杀
  await (await import('node:fs/promises')).writeFile(join(tmpDir, 'inside.txt'), 'ok', 'utf8');
  const normalized = await k.tools.call('fs_read', { path: 'sub/../inside.txt' });
  assert.equal(normalized.ok, true, `工作区内 a/../b 应放行，实际: ${normalized.error}`);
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

await test('技能路由：兼容外部索引格式（临时构造）', async () => {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const ext = join(tmpDir, 'ext');
  await mkdir(join(ext, 'sk'), { recursive: true });
  await writeFile(join(ext, 'skil.md'), '# 外部技能正文\n', 'utf8');
  const idxFile = join(ext, 'index.json');
  await writeFile(idxFile, JSON.stringify({
    skills: [{ id: 'ext-demo', name: '外部演示技能', description: '演示外部索引字段', file: 'skil.md', level: 'pure-method' }],
  }), 'utf8');
  const r = new SkillRouter({ indexPath: idxFile });
  await r.load();
  assert.equal(r.count, 1);
  const hit = r.match('外部演示技能', { limit: 2 });
  assert.ok(hit.length > 0, '外部索引应可路由');
  assert.equal(hit[0].score > 0, true);
  assert.equal(hit[0]._candidates, undefined, 'match 结果不应泄漏内部候选路径');
  const body = await r.readBody('ext-demo');
  assert.ok(body && body.includes('外部技能正文'), `应读到正文，实际: ${body}`);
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
  // 内置类型从 3 种扩到 6 种（并入 opencode 的 planner/summarizer/titler），
  // 这里断言核心三种仍在、且没有退化成空表
  const builtinNames = k.agents.list().map(t => t.name);
  for (const core of ['explorer', 'reviewer', 'writer']) {
    assert.ok(builtinNames.includes(core), `内置应保留 ${core}`);
  }
  assert.ok(k.agents.list().length >= 3, '内置类型不应少于 3 种');
});

await test('子代理：只读批量任务有界并行、失败隔离且按输入顺序返回', async () => {
  const k = await makeKernel();
  const pending = new Map();
  const started = [];
  let active = 0;
  let maxActive = 0;
  k.agents.setSpawner((spec, task) => new Promise((resolve, reject) => {
    active++;
    maxActive = Math.max(maxActive, active);
    started.push(task);
    pending.set(task, {
      resolve: (value) => { active--; resolve(value); },
      reject: (error) => { active--; reject(error); },
    });
  }));

  const batch = k.agents.spawnMany([
    { name: 'explorer', task: '第一项' },
    { name: 'reviewer', task: '第二项' },
    { name: 'explorer', task: '第三项' },
  ], { concurrency: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['第一项', '第二项'], '并发上限为 2 时不应启动第三项');

  // 第二项先失败：只隔离这一项，并立刻给第三项让出并发槽。
  pending.get('第二项').reject(new Error('第二项失败'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['第一项', '第二项', '第三项'], '兄弟任务失败后仍应继续调度');
  pending.get('第三项').resolve({ text: '第三项结果' });
  pending.get('第一项').resolve({ text: '第一项结果' });

  const results = await batch;
  assert.equal(maxActive, 2, `实际峰值并发 ${maxActive}，超过上限 2`);
  assert.equal(results.length, 3);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].result.text, '第一项结果', '结果必须保持输入顺序而非完成顺序');
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /第二项失败/);
  assert.equal(results[2].ok, true);
  assert.equal(results[2].result.text, '第三项结果');
});

await test('子代理：批量入口在任何任务启动前拒绝写代理', async () => {
  const k = await makeKernel();
  let spawnerCalls = 0;
  k.agents.setSpawner(async () => { spawnerCalls++; return { text: '不应执行' }; });
  await assert.rejects(
    () => k.agents.spawnMany([
      { name: 'explorer', task: '只读任务' },
      { name: 'writer', task: '并发改文件' },
    ]),
    /只读|写/,
  );
  assert.equal(spawnerCalls, 0, '发现写代理时不得先启动前面的只读任务');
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
  for (const name of ['session.start', 'turn.run', 'prompt.compose', 'model.complete', 'model.classify', 'tool.check', 'tool.call', 'tool.list', 'agent.spawn', 'agent.spawnMany', 'agent.list', 'state.set']) {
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

// 17. 清空上下文（keepRecent=0 的真实语义）
await test('上下文清空：keepRecent=0 只留摘要条', async () => {
  const k = await makeKernel();
  const s = await k.createSession({});
  for (let i = 0; i < 6; i++) {
    s.memory.addUser(`旧问题 ${i}`);
    s.memory.addAssistant(`旧回答 ${i}`);
  }
  const r = await k.compact(s, { keepRecent: 0 });
  assert.equal(r.summarized, true);
  assert.equal(s.memory.messages.length, 1, `清空后应只剩 1 条摘要，实际 ${s.memory.messages.length}`);
  assert.ok(s.memory.messages[0].content.includes('摘要'));
});

// 18. 摘要器必须真接上（私有字段不能靠外部挂属性）
await test('压缩：注入的摘要器真正生效', async () => {
  const fakeModel = {
    name: 'fake-summarizer',
    complete: async () => ({ text: '真摘要XYZ：已确认口径 3 条', toolCalls: [], usage: { input: 0, output: 0 }, stopReason: 'stop' }),
  };
  const k = await FusionKernel.create({ model: fakeModel, workspace: tmpDir, dataDir: undefined });
  const s = await k.createSession({});
  for (let i = 0; i < 10; i++) {
    s.memory.addUser(`问题 ${i}`);
    s.memory.addAssistant(`回答 ${i}`);
  }
  await k.compact(s, { keepRecent: 2 });
  assert.ok(s.memory.messages[0].content.includes('真摘要XYZ'),
    `摘要未生效，实际首条: ${s.memory.messages[0].content.slice(0, 60)}`);
});

// 19. 中止后不能留下没有回复的 tool_calls（否则下一轮协议 400，会话坏死）
await test('中止：未执行的工具调用补位，协议保持完整', async () => {
  const k = await makeKernel({
    script: [
      { toolCalls: [{ name: 'fs_list', input: { dir: '.' } }, { name: 'fs_list', input: { dir: '.' } }] },
      { text: '不该到这里' },
    ],
  });
  const s = await k.createSession({});
  let aborted = false;
  const r = await k.runTurn(s, '两个调用', {
    onEvent: (rec) => {
      if (!aborted && rec.event === 'tool.check') { aborted = true; k.abortTurn(s); }
    },
  });
  assert.equal(aborted, true);
  const assistantIdx = s.memory.messages.findIndex(m => m.tool_calls?.length);
  assert.ok(assistantIdx >= 0, '应有带 tool_calls 的 assistant 消息');
  const ids = s.memory.messages[assistantIdx].tool_calls.map(tc => tc.id);
  const replied = s.memory.messages.filter(m => m.role === 'tool' && m.tool_call_id);
  assert.equal(replied.length, ids.length, `tool_calls=${ids.length} 但 tool 回复=${replied.length}，协议会 400`);
  for (const id of ids) assert.ok(replied.some(m => m.tool_call_id === id), `缺少 ${id} 的回复`);
});

// 20. 目录列举必须有条目上限
await test('fs_list：条目上限生效并标记截断', async () => {
  const bulk = join(tmpDir, 'bulk');
  await mkdir(bulk, { recursive: true });
  for (let i = 0; i < 30; i++) await writeFile(join(bulk, `f${i}.txt`), 'x', 'utf8');
  const k = await makeKernel();
  const r = await k.tools.call('fs_list', { dir: 'bulk', maxItems: 5 });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.value.count <= 5, `应被上限截断，实际 ${r.value.count}`);
  assert.equal(r.value.truncated, true);
});

// 21. 二进制文件不能被当成文本吐出来
await test('fs_read：二进制文件不当文本读', async () => {
  const bin = join(tmpDir, 'blob.bin');
  await writeFile(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xff, 0xfe, 0x01]));
  const k = await makeKernel();
  const r = await k.tools.call('fs_read', { path: 'blob.bin' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.value.binary, true, '应识别为二进制');
  assert.ok(r.value.text.includes('二进制文件'));
});

// 22. 内置规则必须真进系统提示，不能是躺在目录里的死文件
await test('规则：内置规则装载并进入系统提示', async () => {
  const k = await makeKernel();
  assert.ok(k.rulesText.length > 500, `规则未装载，长度=${k.rulesText.length}`);
  assert.ok(k.rulesText.includes('工具使用纪律'), '应含工具纪律规则');

  const composed = await k.composer.compose({ identity: 'x', rules: k.rulesText.slice(0, 8000), task: 't' });
  assert.ok(composed.system.includes('工具使用纪律'), '规则应出现在系统提示里');

  const s = await k.createSession({});
  const r = await k.runTurn(s, '随便问一句');
  const pc = r.events.find(e => e.event === 'prompt.compose');
  assert.ok(pc.payload.sections.includes('rules'), `分节里应有 rules，实际: ${pc.payload.sections.join(',')}`);
});

// 23. 长期事实要能进记忆节
await test('长期事实：setFacts 后进入记忆节', async () => {
  const k = await makeKernel();
  const s = await k.createSession({});
  k.setFacts(s, { 目标: '做任意平台的总控Agent' });
  const r = await k.runTurn(s, '继续');
  const pc = r.events.find(e => e.event === 'prompt.compose' && e.payload.step === 1);
  assert.ok(pc.payload.sections.includes('memory'), `记忆节应出现，实际: ${pc.payload.sections.join(',')}`);
});

// 24. 子代理嵌套深度必须被呼叫链上的真实深度拦住
await test('子代理：嵌套递归被深度上限拦截', async () => {
  const k = await makeKernel({ script: [{ text: '子代理完成' }, { text: '子代理完成' }] });
  let spawnerCalls = 0;
  k.agents.setSpawner(async (spec, task) => {
    spawnerCalls++;
    return k.agents.spawn('explorer', task);
  });
  await k.agents.spawn('explorer', '嵌套试试');
  assert.ok(spawnerCalls <= 2, `递归未被拦住，spawner 被调用 ${spawnerCalls} 次`);
});

// 25. 持久 KV 并发 load 必须是同一份数据
await test('DiskStore：并发 load 只读一次、不互相覆盖', async () => {
  const file = join(tmpDir, 'kv2.json');
  await writeFile(file, JSON.stringify({ seed: 1 }), 'utf8');
  const ds = new DiskStore(file);
  const [a, b] = await Promise.all([ds.load(), ds.load()]);
  assert.equal(a, b, '并发 load 应返回同一对象');
  assert.equal(a.seed, 1);
  await ds.set('extra', 2);
  assert.equal(await ds.get('extra'), 2);
  await ds.close();   // 停掉定时器，否则后面的目录清理会和后台写盘撞上
});

// 26. 软链逃逸：默认从严；开关打开后放行
await test('工具沙箱：软链指向区外默认拒绝，开关打开后放行', async () => {
  const fsp = await import('node:fs/promises');
  const outDir = join(__dir, '.tmp-outside');
  await fsp.rm(outDir, { recursive: true, force: true });
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(join(outDir, 'secret.txt'), 'TOP-SECRET-OUTSIDE', 'utf8');

  const linkPath = join(tmpDir, 'outlink');
  try {
    await fsp.symlink(outDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    console.log(`        (建链接失败，跳过本项: ${e.message})`);
    await fsp.rm(outDir, { recursive: true, force: true });
    return;
  }

  try {
    const strict = await makeKernel();
    const denied = await strict.tools.call('fs_read', { path: 'outlink/secret.txt' });
    assert.equal(denied.ok, false, 'auto 档应自动拒绝穿过软链');
    assert.ok(/越界|链接/.test(denied.error), `错误应说明越界，实际: ${denied.error}`);

    const lax = await FusionKernel.create({
      model: createModel({ backend: 'mock' }),
      workspace: tmpDir,
      permissionMode: 'loose',
      dataDir: undefined,
    });
    const allowed = await lax.tools.call('fs_read', { path: 'outlink/secret.txt' });
    assert.equal(allowed.ok, true, `宽档应放行，实际: ${allowed.error}`);
    assert.ok(allowed.value.text.includes('TOP-SECRET-OUTSIDE'), '应真的读到区外内容');

    // 严档：先问一次（读工具本身要允许），再问一次（链接指向区外），两次都批才放行
    let asks = 0;
    const askedList = [];
    const strictAsk = await FusionKernel.create({
      model: createModel({ backend: 'mock' }),
      workspace: tmpDir,
      permissionMode: 'strict',
      onAsk: async (req) => { asks += 1; askedList.push(req.escalation || 'tool'); return true; },
      dataDir: undefined,
    });
    const strictOk = await strictAsk.tools.call('fs_read', { path: 'outlink/secret.txt' });
    assert.equal(strictOk.ok, true, `严档两次都批应放行，实际: ${strictOk.error}`);
    assert.ok(strictOk.value.text.includes('TOP-SECRET-OUTSIDE'));
    assert.equal(asks, 2, `严档应询问两次（工具+链接），实际 ${asks} 次`);
    assert.ok(askedList.includes('link-outside'), '第二次询问应标记为链接越界');

    // 严档：链接那一次不批 → 拒绝
    const strictDeny = await FusionKernel.create({
      model: createModel({ backend: 'mock' }),
      workspace: tmpDir,
      permissionMode: 'strict',
      onAsk: async (req) => req.escalation === undefined,  // 工具本身批，链接越界不批
      dataDir: undefined,
    });
    const denyRes = await strictDeny.tools.call('fs_read', { path: 'outlink/secret.txt' });
    assert.equal(denyRes.ok, false, '严档链接那一次不批应拒绝');
    assert.ok(/未授权/.test(denyRes.error), `应说明未授权，实际: ${denyRes.error}`);

    // 严档：链接越界但没有授权回调 → 拒绝而不是崩
    const strictNoApprover = await FusionKernel.create({
      model: createModel({ backend: 'mock' }),
      workspace: tmpDir,
      permissionMode: 'strict',
      dataDir: undefined,
    });
    const noApprover = await strictNoApprover.tools.call('fs_read', { path: 'outlink/secret.txt' });
    assert.equal(noApprover.ok, false, '无授权回调时应拒绝');
    assert.ok(/未授权|未配置/.test(noApprover.error), `错误应清楚，实际: ${noApprover.error}`);
  } finally {
    try { await fsp.unlink(linkPath); } catch { await fsp.rmdir(linkPath).catch(() => {}); }
    await fsp.rm(outDir, { recursive: true, force: true });
  }
});

// 27. 工作区还不存在时，首次写入不能被新加的 realpath 判定误杀
await test('工具沙箱：工作区目录尚不存在时仍可写入', async () => {
  const ghost = join(tmpDir, 'ghost', 'deeper');
  const k = await FusionKernel.create({
    model: createModel({ backend: 'mock' }),
    workspace: ghost,
    onAsk: async () => true,
    dataDir: undefined,
  });
  const r = await k.tools.call('fs_write', { path: 'a.txt', content: 'new workspace' });
  assert.equal(r.ok, true, `不应误杀，实际: ${r.error}`);
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(join(ghost, 'a.txt'), 'utf8'), 'new workspace');

  // 但这个不存在的工作区里，越界路径仍必须被拒
  const bad = await k.tools.call('fs_read', { path: '../../outside.txt' });
  assert.equal(bad.ok, false, '越界仍应拒绝');
});

// 30. 人机交互：ask 的四种真实返回
await test('人机交互：ask 拿到回答与选择，空答复和超时都算跳过', async () => {
  let reply = { reply: '用 A 方案' };
  const hub = new InteractionHub({ bridge: async () => reply, timeoutMs: 400 });

  const a1 = await hub.ask({ question: '选哪个方案？' });
  assert.equal(a1.outcome, OUTCOME.ANSWERED);
  assert.equal(a1.reply, '用 A 方案');
  assert.ok(describeOutcome(a1).includes('用 A 方案'));

  reply = { selected: ['A', 'B'] };
  const a2 = await hub.ask({ question: '选', options: ['A', 'B'], multiSelect: true });
  assert.equal(a2.outcome, OUTCOME.ANSWERED);
  assert.deepEqual(a2.selected, ['A', 'B']);

  reply = { skipped: true, reason: 'user_skip' };
  const a3 = await hub.ask({ question: '非要问' });
  assert.equal(a3.outcome, OUTCOME.SKIPPED);

  reply = { reply: '   ' };
  const a4 = await hub.ask({ question: '非要问' });
  assert.equal(a4.outcome, OUTCOME.SKIPPED, '空答复不能当同意');
  assert.equal(a4.reason, 'empty_reply');

  const slow = new InteractionHub({
    bridge: () => new Promise(r => setTimeout(() => r({ reply: '来晚了' }), 400)),
    timeoutMs: 120,
  });
  const a5 = await slow.ask({ question: '在吗' });
  assert.equal(a5.outcome, OUTCOME.SKIPPED);
  assert.equal(a5.reason, 'timeout');
  assert.ok(a5.text.includes('未回应'), `超时要说明，实际: ${a5.text}`);
});

// 31. 人机交互：confirm 两态 + 宽档自动放行
await test('人机交互：confirm 只有准/不准，宽档不再打扰用户', async () => {
  const no = new InteractionHub({ bridge: async () => ({ allowed: false }), timeoutMs: 400 });
  const r1 = await no.confirm({ operation: '删除 12 个文件', paths: [join(tmpDir, 'x')] });
  assert.equal(r1.outcome, OUTCOME.REJECTED);
  assert.ok(describeOutcome(r1).includes('拒绝'));

  const yes = new InteractionHub({ bridge: async () => ({ allowed: true }), timeoutMs: 400 });
  const r2 = await yes.confirm({ operation: '覆盖 report.docx' });
  assert.equal(r2.outcome, OUTCOME.APPROVED);

  let bridgeCalls = 0;
  const k = await FusionKernel.create({
    model: createModel({ backend: 'mock' }),
    workspace: tmpDir,
    permissionMode: 'loose',
    dataDir: undefined,
    onInteract: async () => { bridgeCalls++; return { allowed: true }; },
  });
  const t = await k.tools.call('user_confirm', { operation: '删除临时目录' });
  assert.equal(t.ok, true, t.error);
  assert.equal(t.value.outcome, OUTCOME.APPROVED);
  assert.equal(bridgeCalls, 0, '宽档下不该再去问人');
});

// 32. 人机交互：授权必须真覆盖请求路径
await test('人机交互：授权未覆盖的路径按拒绝，已授权的复用不再打扰', async () => {
  const pA = join(tmpDir, 'wk-a');
  const pB = join(tmpDir, 'wk-b');
  let asked = 0;
  const hub = new InteractionHub({
    bridge: async () => { asked++; return { allowed: true, paths: [pA] }; },
    timeoutMs: 400,
  });

  // 要 A 和 B，用户只批 A → 不能假装拿到 B
  const r1 = await hub.authorize({ access: 'write', paths: [join(pA, 'f.txt'), join(pB, 'g.txt')] });
  assert.equal(r1.outcome, OUTCOME.REJECTED);
  assert.equal(r1.reason, 'not_covered');
  assert.deepEqual(r1.missingPaths, [join(pB, 'g.txt')]);
  assert.ok(describeOutcome(r1).includes('未覆盖'));

  // 只要 A 的子路径 → 复用刚才的授权，不再问
  const before = asked;
  const r2 = await hub.authorize({ access: 'read', paths: [join(pA, 'deep', 'h.txt')] });
  assert.equal(r2.outcome, OUTCOME.APPROVED);
  assert.equal(r2.reused, true);
  assert.equal(asked, before, '已授权的不该重复打扰');

  // 换 scope 就要重新问
  const r3 = await hub.authorize({ access: 'read', paths: [join(pA, 'z.txt')], scopeKey: 'other' });
  assert.equal(r3.outcome, OUTCOME.APPROVED);
  assert.equal(asked, before + 1);
});

// 33. 人机交互：没桥不能假装批，没现场不能请人接管
await test('人机交互：无桥一律不可用，无页面不能请求接管', async () => {
  const bare = new InteractionHub({});
  assert.equal(bare.hasBridge, false);
  const r1 = await bare.ask({ question: '在吗' });
  assert.equal(r1.outcome, OUTCOME.UNAVAILABLE);
  assert.equal(r1.reason, 'no_bridge');
  const r2 = await bare.confirm({ operation: '危险操作' });
  assert.equal(r2.outcome, OUTCOME.UNAVAILABLE, '没有桥绝不能默认放行');
  const r3 = await bare.authorize({ access: 'write', paths: [join(tmpDir, 'q')] });
  assert.equal(r3.outcome, OUTCOME.UNAVAILABLE);

  const hub = new InteractionHub({ bridge: async () => ({ completed: true }), timeoutMs: 400 });
  const t1 = await hub.takeover({ type: 'login', prompt: '请登录', requiresOpenPage: true, hasOpenPage: false });
  assert.equal(t1.outcome, OUTCOME.UNAVAILABLE);
  assert.equal(t1.reason, 'no_open_page');

  const t2 = await hub.takeover({ type: 'captcha', prompt: '过验证码', requiresOpenPage: true, hasOpenPage: true });
  assert.equal(t2.outcome, OUTCOME.APPROVED);

  const broken = new InteractionHub({ bridge: async () => { throw new Error('UI 崩了'); }, timeoutMs: 400 });
  const b1 = await broken.ask({ question: '在吗' });
  assert.equal(b1.outcome, OUTCOME.UNAVAILABLE);
  assert.equal(b1.reason, 'bridge_error');
  assert.ok(b1.message.includes('UI 崩了'));
});

// 34. 人机交互：模型调 user_ask，答复真回灌进上下文
await test('人机交互：模型可调 user_ask，答复以人话回灌', async () => {
  const k = await FusionKernel.create({
    model: createModel({
      backend: 'mock',
      script: [
        { toolCalls: [{ name: 'user_ask', input: { question: '用 A 还是 B？', options: ['A', 'B'] } }] },
        { text: '好，按 A 来。' },
      ],
    }),
    workspace: tmpDir,
    dataDir: undefined,
    onInteract: async () => ({ selected: ['A'] }),
  });
  const s = await k.createSession({ meta: { platform: 'test' } });
  const r = await k.runTurn(s, '帮我做');
  assert.equal(r.ok, true, r.error);
  const toolMsg = s.memory.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg.content.includes('用户选择：A'), `回灌应含选择，实际: ${toolMsg.content.slice(0, 120)}`);
});

// 35. 消息游标：重复丢弃、有洞先存、接上后连续吐出
await test('消息游标：重复丢弃、有洞不跳、接上后连续吐出', async () => {
  const c = new MessageCursor();
  const r1 = c.ingest({ agentId: 'a', seq: 1, payload: 'm1' });
  assert.equal(r1.status, INGEST.NEW);

  const r2 = c.ingest({ agentId: 'a', seq: 1, payload: 'm1' });
  assert.equal(r2.status, INGEST.DUPLICATE);
  assert.equal(r2.reason, 'already_emitted');

  // 跳过 2~4 直接来 5：存着，不消费
  const r3 = c.ingest({ agentId: 'a', seq: 5, payload: 'm5' });
  assert.equal(r3.status, INGEST.BUFFERED);
  assert.equal(r3.reason, 'gap');
  assert.equal(c.lastSeq('a'), 1);
  assert.equal(c.hasGap('a'), true);

  const r4 = c.ingest({ agentId: 'a', seq: 2, payload: 'm2' });
  assert.equal(r4.status, INGEST.NEW);
  assert.equal(c.lastSeq('a'), 2);

  c.ingest({ agentId: 'a', seq: 3, payload: 'm3' });
  const r6 = c.ingest({ agentId: 'a', seq: 4, payload: 'm4' });
  assert.deepEqual(r6.emitted.map(x => x.seq), [4, 5], '接上后应连带吐出暂存的 5');
  assert.equal(c.lastSeq('a'), 5);
  assert.equal(c.hasGap('a'), false);

  // 快照能换端接着来
  const snap = c.snapshot();
  const c2 = new MessageCursor().restore(snap);
  assert.equal(c2.lastSeq('a'), 5);
  assert.equal(c2.ingest({ agentId: 'a', seq: 5, payload: 'm5' }).status, INGEST.DUPLICATE);
});

// 36. 消息游标：断线补页 + 上游不前进要报错
await test('消息游标：断线补页能补齐，上游不前进必须报错', async () => {
  const c = new MessageCursor();
  c.ingest({ agentId: 'b', seq: 1, payload: 'm1' });
  const all = [2, 3, 4, 5, 6].map(s => ({ seq: s, payload: 'm' + s }));
  const fetchPage = async ({ beginSeq, limit }) => {
    const b = Number(beginSeq);
    const items = all.filter(x => x.seq >= b).slice(0, limit);
    const hasMore = items.length > 0 && items[items.length - 1].seq < 6;
    return { items, hasMore, nextSeq: hasMore ? items[items.length - 1].seq + 1 : undefined };
  };
  const res = await c.backfill({ fetchPage, agentId: 'b', limit: 2 });
  assert.equal(c.lastSeq('b'), 6);
  assert.equal(res.gapLeft, false);
  assert.equal(res.items, 5);

  // hasMore 说还有，但 nextSeq 不前进 → 必须抛错而不是空转
  const bad = new MessageCursor();
  bad.ingest({ agentId: 'c', seq: 1, payload: 'x' });
  await assert.rejects(
    () => bad.backfill({ agentId: 'c', fetchPage: async () => ({ items: [], hasMore: true, nextSeq: 2 }) }),
    /非前进/,
  );

  // 上游抛错 → 重试后仍失败则报错，不静默吞
  let tries = 0;
  await assert.rejects(
    () => bad.backfill({ agentId: 'd', maxRetry: 2, fetchPage: async () => { tries++; throw new Error('网络抖了'); } }),
    /补页失败/,
  );
  assert.equal(tries, 2);
});

await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exitCode = 1;
