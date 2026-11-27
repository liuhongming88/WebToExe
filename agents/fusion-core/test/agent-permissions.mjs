// agent 级资源权限的回归测试：纯逻辑 + 注册表 + 真回合拦截
//
// 为什么单独一份：smoke.mjs 覆盖的是工具层权限门，这一层是新增的资源级约束，
// 它只收紧不放宽；用一条真回合（mock 模型 + 真实 fs_read）证明拦截确实发生在执行前，
// 而不是靠读代码猜。

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EFFECT, matchResource, normalizePermissions, resolvePermission,
  actionOfTool, resourceOfInput, permissionsFromTools, describePermissions,
} from '../src/agent_permissions.mjs';
import { AgentRegistry, BUILTIN_AGENT_TYPES } from '../src/agents.mjs';
import { FusionKernel } from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';

let pass = 0, fail = 0;
const fails = [];

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; fails.push(name); console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
function eq(name, actual, expect) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expect), `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expect)}`);
}

console.log('\n=== fusion-core agent 权限 ===\n');

// ---- 1. glob 与动作映射 ----
eq('glob：*.env 命中深层路径', matchResource('*.env', 'C:/repo/app/.env'), true);
eq('glob：*.env 不命中 .env.example 之外的无关名', matchResource('*.env', 'C:/repo/app/env.txt'), false);
eq('glob：plan/* 命中子目录文件', matchResource('plan/*', 'plan/step1.md'), true);
eq('glob：反斜杠统一按 / 处理', matchResource('*.env', 'C:\\repo\\app\\.env'), true);
eq('glob：问号单字符', matchResource('a?.md', 'ab.md'), true);
eq('glob：问号不跨字符', matchResource('a?.md', 'a12.md'), false);
eq('动作映射：fs_read → read', actionOfTool('fs_read'), 'read');
eq('动作映射：fs_write → write', actionOfTool('fs_write'), 'write');
eq('动作映射：未知工具归 tool', actionOfTool('weird_tool'), 'tool');
eq('资源提取：path 优先', resourceOfInput({ path: 'a/.env', cmd: 'ls' }), 'a/.env');
eq('资源提取：无字段按 *', resourceOfInput({}), '*');

// ---- 2. 规则求值：后写覆盖先写 ----
// 规则书写约定：后写的覆盖先写的，所以"先宽后禁"；没写的动作落到默认 deny，
// 不要用 `*:* deny` 兜底——它写在最后会把前面的 allow 一起盖掉（这坑实际踩过）。
const perms = normalizePermissions([
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'deny' },
]);
eq('求值：普通文件放行', resolvePermission(perms, 'read', 'src/a.ts').decision, EFFECT.ALLOW);
eq('求值：.env 被后置规则拦下', resolvePermission(perms, 'read', 'src/.env').decision, EFFECT.DENY);
eq('求值：写操作落到默认 deny', resolvePermission(perms, 'write', 'src/a.ts').decision, EFFECT.DENY);
eq('求值：命中规则可追溯', resolvePermission(perms, 'read', 'src/.env').rule, '#2 read:*.env=deny');
eq('求值：无规则数组时安全默认 deny', resolvePermission([], 'read', 'a').decision, EFFECT.DENY);

// ---- 3. 老式 tools 白名单折算 ----
const derived = permissionsFromTools(['fs_list', 'fs_read', 'fs_write']);
eq('折算：读类合并成一条 read allow', derived.filter(p => p.action === 'read').length, 1);
eq('折算：写类存在 write allow', derived.some(p => p.action === 'write' && p.effect === 'allow'), true);
eq('折算：不追加兜底 deny（默认即 deny）', derived.some(p => p.action === '*'), false);
eq('折算：空 tools 不产生规则', permissionsFromTools([]), null);
eq('非法 effect 直接报错', (() => {
  try { normalizePermissions([{ action: 'read', resource: '*', effect: 'yes' }]); return 'no-error'; }
  catch { return 'threw'; }
})(), 'threw');

// ---- 4. 注册表 ----
const reg = new AgentRegistry({ spawner: async () => ({ text: 'x' }) });
reg.register({ name: 'probe', tools: ['fs_read'] });
eq('注册：只有 tools 时自动折算成权限', reg.check('probe', 'read', 'a.ts').decision, 'allow');
eq('注册：未列出的动作被折算规则拒绝', reg.check('probe', 'write', 'a.ts').decision, 'deny');
ok('注册：非法 mode 直接报错', (() => {
  try { reg.register({ name: 'bad', mode: 'super' }); return false; } catch { return true; }
})());
reg.register({
  name: 'reader', mode: 'primary',
  permissions: [
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'deny' },
  ],
});
eq('注册：显式 permissions 生效', reg.check('reader', 'read', 'src/x.ts').decision, 'allow');
eq('注册：显式 permissions 拦 .env', reg.check('reader', 'read', 'src/.env').decision, 'deny');
eq('注册：mode 被记录', reg.list().find(t => t.name === 'reader').mode, 'primary');
eq('visible() 不含 hidden', AgentRegistry.prototype.visible.call(reg).every(t => t.hidden === false), true);

const builtinReg = new AgentRegistry({});
for (const t of BUILTIN_AGENT_TYPES) builtinReg.register(t);
eq('内置：explorer 拦 .env', builtinReg.check('explorer', 'read', 'app/.env').decision, 'deny');
eq('内置：explorer 放行普通源码', builtinReg.check('explorer', 'read', 'app/main.ts').decision, 'allow');
eq('内置：explorer 不许写', builtinReg.check('explorer', 'write', 'app/main.ts').decision, 'deny');
eq('内置：planner 只许写 .plan/', (
  builtinReg.check('planner', 'write', '.plan/plan.md').decision === 'allow'
  && builtinReg.check('planner', 'write', 'app/main.rs').decision === 'deny'
), true);
eq('内置：summarizer 无任何工具权限', builtinReg.check('summarizer', 'read', 'a').decision, 'deny');
ok('内置：summarizer/titler 隐藏', BUILTIN_AGENT_TYPES
  .filter(t => ['summarizer', 'titler'].includes(t.name)).every(t => t.hidden === true));
eq('内置：description 齐备（模型靠它决定分兵）', BUILTIN_AGENT_TYPES.every(t => t.description && t.description.length > 8), true);
eq('描述函数可用', typeof describePermissions(perms), 'string');

// ---- 5. 真回合：拦截发生在 fs_read 执行之前 ----
const root = await mkdtemp(join(tmpdir(), 'fusion-perm-'));
const secretDir = join(root, 'app');
await mkdir(secretDir, { recursive: true });
const envPath = join(secretDir, '.env');
const txtPath = join(secretDir, 'ok.txt');
await writeFile(envPath, 'SECRET=TOP-SECRET-INSIDE');
await writeFile(txtPath, 'PLAIN-OK');

/** 第一次产出一个 fs_read 调用，第二次根据"是否读到密文"作答，用结果反证拦截 */
function scriptFor(pathToRead) {
  return [
    { toolCalls: [{ name: 'fs_read', input: { path: pathToRead } }] },
    (req) => {
      // 不猜字段名，整体序列化后再判，免得因为 req 结构变化把断言测成假阳性
      const seen = JSON.stringify(req);
      return { text: seen.includes('TOP-SECRET-INSIDE') ? 'LEAKED' : (seen.includes('PLAIN-OK') ? 'READ-OK' : 'BLOCKED') };
    },
  ];
}

async function runWith(agentSpec, pathToRead) {
  const kernel = await FusionKernel.create({
    model: createModel({ backend: 'mock', script: scriptFor(pathToRead) }),
    fsRoot: root,
    workspace: root,
    permissionMode: 'loose',
    loadRules: false,
    agentTypes: [agentSpec],
  });
  const s = await kernel.createSession({ meta: { platform: 'test' }, tools: ['fs_read'] });
  // 直接给会话挂上 agent 定义带来的两层约束（与 #runSubAgent 同路径）
  s.agentName = agentSpec.name;
  s.agentPermissions = normalizePermissions(agentSpec.permissions);
  const r = await kernel.runTurn(s, '读这个文件');
  return r.text || '';
}

const guarded = {
  name: 'guarded', tools: ['fs_read'],
  permissions: [
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'deny' },
  ],
};
eq('真回合：agent 层拦下 .env，密文没进模型', await runWith(guarded, envPath), 'BLOCKED');
eq('对照：同一条链路读普通文件能过', await runWith(guarded, txtPath), 'READ-OK');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) { console.log('失败项：' + fails.join('、')); process.exitCode = 1; }
