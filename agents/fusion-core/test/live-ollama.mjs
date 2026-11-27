// 真模型联调：接本机 Ollama 跑完整工具回合（不是 mock）
// 用法：node test/live-ollama.mjs [模型名] [问题]
// 默认模型取环境变量 FUSION_OLLAMA_MODEL，否则 spark-x2.6-4b:q4

import FusionKernel from '../src/kernel.mjs';
import { createModel } from '../src/model.mjs';
import { SkillRouter } from '../src/skills.mjs';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const modelName = process.argv[2] || process.env.FUSION_OLLAMA_MODEL || 'spark-x2.6-4b:q4';
const question = process.argv[3] || '列出当前工作目录下有哪些文件，请调用工具查，不要猜。';

const model = createModel({
  backend: 'ollama',
  baseURL: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
  model: modelName,
  timeoutMs: 300_000,
  temperature: 0,
});

const indexPath = [join(__dir, '..', 'skills', 'index.json'), join(__dir, '..', '..', '..', 'docs', 'agent-fusion', 'fused', 'skills-index.json')].find(existsSync);
let skills = null;
if (indexPath) {
  skills = new SkillRouter({ indexPath });
  await skills.load();
}

const kernel = await FusionKernel.create({
  model,
  skills,
  workspace: resolve(__dir, '..'),
  maxSteps: 4,
});

console.log(`模型: ${modelName}   技能: ${skills?.count ?? 0} 项`);
console.log(`问题: ${question}\n`);

const s = await kernel.createSession({ meta: { platform: 'local-ollama', cwd: resolve(__dir, '..') } });
const t0 = Date.now();
const r = await kernel.runTurn(s, question, {
  onEvent: (rec) => {
    const p = rec.payload || {};
    const brief =
      rec.event === 'tool.call' ? ` ${p.name} ok=${p.ok}` :
      rec.event === 'tool.check' ? ` ${p.name} -> ${p.decision}` :
      rec.event === 'model.complete' ? ` stop=${p.stopReason}` :
      rec.event === 'prompt.compose' ? ` sections=${p.sections?.join(',')} chars=${p.totalChars}` :
      '';
    console.log(`  [${rec.event}]${brief}`);
  },
});

console.log(`\n${'='.repeat(60)}`);
console.log(`最终答复:\n${r.text || '(空)'}`);
console.log(`${'='.repeat(60)}`);
console.log(`ok=${r.ok} 步数=${r.steps} 工具调用=${r.toolCalls} 用时=${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`tokens: 输入=${r.usage.input} 输出=${r.usage.output}  结束=${r.stopReason}`);
if (r.error) console.log(`错误: ${r.error}`);

// 检查工具结果是否真回灌给了模型
const toolMsg = s.memory.messages.find(m => m.role === 'tool');
if (toolMsg) {
  console.log(`\n工具回灌内容前 200 字:\n${String(toolMsg.content).slice(0, 200)}`);
} else {
  console.log('\n[注意] 记忆里没有 role:tool 消息，模型可能没真正调用工具');
}

process.exitCode = r.ok && r.toolCalls > 0 ? 0 : 1;
