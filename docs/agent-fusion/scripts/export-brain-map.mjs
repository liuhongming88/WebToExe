// 把 WorkBuddy agent-harness 的 host-api.json 契约导出为可读的 Markdown 结构图
// 输入：host-api.json（21 services / 143 events / 562 types）
// 输出：brains/workbuddy-brain-map.md
import fs from 'node:fs';
import path from 'node:path';

const src = process.argv[2];
const out = process.argv[3];
if (!src || !out) { console.error('usage: node export-brain-map.mjs <host-api.json> <out.md>'); process.exit(1); }

const api = JSON.parse(fs.readFileSync(src, 'utf8'));
const L = [];
const p = (s = '') => L.push(s);

p('# WorkBuddy Agent 运行时契约（大脑结构图）');
p('');
p(`> 来源：\`${path.basename(path.dirname(path.dirname(src)))}/host-api.json\`（\`@genie/agent-harness\` 内置 mod host API）`);
p(`> 规模：**${api.services.length} 个服务 / ${api.events.length} 个事件 / ${Object.keys(api.types).length} 个类型**`);
p('> 性质：这是 agent 内核的公开契约（插件/扩展可调用的宿主 API），不是提示词。');
p('');
p('## 1. 服务列表（21）');
p('');
p('| 服务 | 方法数 | 职责 |');
p('|---|---|---|');
for (const s of api.services) {
  p(`| \`${s.name}\` | ${s.methods?.length ?? 0} | ${(s.description || '').replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 80)} |`);
}
p('');
p('## 2. 核心器官：方法签名');
for (const name of ['model', 'prompt', 'turn', 'tool', 'agent', 'session']) {
  const s = api.services.find(x => x.name === name);
  if (!s) continue;
  p('');
  p(`### ${name} — ${(s.description || '').replace(/\n/g, ' ')}`);
  p('');
  for (const m of (s.methods || [])) {
    p(`- \`${m.name}\` — \`${String(m.signature).replace(/\n/g, ' ').slice(0, 200)}\``);
    const d = (m.description || '').replace(/\n/g, ' ').trim();
    if (d) p(`  - ${d.slice(0, 260)}`);
  }
}
p('');
p('## 3. 事件总线（143）');
p('');
const groups = {
  '回合循环': /^turn\./,
  '提示组装': /^prompt\./,
  '工具与权限': /^(tool|mcp)\./,
  '模型调用': /^model\./,
  '会话与上下文': /^session\./,
  '子代理': /^agent\./,
  '技能与命令': /^(skill|command)\./,
  '记忆与状态': /^(store|state|settings|config)\./,
  '环境手脚': /^(fs|process|http|env|clock)\./,
  '人机界面': /^ui\./,
  '遥测': /^telemetry\./,
  '插件': /^plugin\./,
  '引擎': /^engine\./,
  'Claude Code 兼容 hook': /^classic\./,
};
for (const [label, re] of Object.entries(groups)) {
  const hits = api.events.filter(e => re.test(e.name));
  if (!hits.length) continue;
  p(`### ${label}（${hits.length}）`);
  p('');
  p('`' + hits.map(e => e.name).join('` · `') + '`');
  p('');
}
p('## 4. 循环骨架（由事件推导）');
p('');
p('```');
p('session.start');
p('  └─ turn.start            ← 一个回合开始，分配 turn id');
p('       ├─ prompt.compose    ← 按 facts 分节组装系统提示（人格/规则/技能/上下文）');
p('       ├─ model.complete    ← 调模型；model.fork 分流，model.classify 意图/标签分类');
p('       ├─ tool.check        ← 工具权限门：decision / reason / rule / ceiling');
p('       ├─ tool.call         ← 执行工具（内置 + MCP）');
p('       ├─ turn.step         ← 回合内推进（工具结果回灌）');
p('       └─ turn.complete     ← 回合结束；turn.abort 可中止');
p('  └─ session.compact       ← 上下文压缩；session.usage 计费度量');
p('```');
p('');
p('## 5. 与"提示词"的区别');
p('');
p('- 提示词是 `prompt.compose` 的**输入参数**（facts/sections），不是大脑本体。');
p('- 大脑本体 = 事件总线 + 服务契约 + 回合状态机 + 工具权限门 + 上下文压缩策略 + 子代理编排。');
p('- `classic.*` 43 个 hook 与 Claude Code 的 hook 命名对齐（PreToolUse/PostToolUse/PreCompact/SubagentStart 等），说明这套循环是业界通用结构，可自研复刻。');

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, L.join('\n'), 'utf8');
console.log(`written ${out}  (${L.length} lines)`);
console.log(`services=${api.services.length} events=${api.events.length} types=${Object.keys(api.types).length}`);
