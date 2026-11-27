#!/usr/bin/env node
// CLI 入口：单次执行 / 交互 REPL / stdin JSON 行（给平台做 sidecar 用）
//
// 用法：
//   node cli.mjs -p "帮我看看这个目录里有什么"
//   node cli.mjs --interactive
//   node cli.mjs --json-lines            # 从 stdin 读 {"message": "..."} 一行一条
//   node cli.mjs --backend openai --base-url https://api.openai.com/v1 --model gpt-4o-mini
//   node cli.mjs --skills-index ./skills/index.json

import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import FusionKernel from './src/kernel.mjs';
import { createModel } from './src/model.mjs';
import { SkillRouter } from './src/skills.mjs';
import { KIND } from './src/interaction.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));

const ALIAS = { p: 'prompt', i: 'interactive', h: 'help' };

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const isLong = a.startsWith('--');
    const isShort = !isLong && a.startsWith('-') && a.length > 1 && !/^-\d/.test(a);
    if (!isLong && !isShort) { out._.push(a); continue; }

    const key = isLong ? a.slice(2) : (ALIAS[a.slice(1)] || a.slice(1));
    const next = argv[i + 1];
    if (next != undefined && !next.startsWith('-')) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

function findSkillsIndex(explicit) {
  if (explicit) return resolve(explicit);
  const candidates = [
    join(__dir, 'skills', 'index.json'),        // 内核自带技能库（唯一来源）
    join(__dir, 'skills-index.json'),           // 外部索引兜底（同目录放置即生效）
  ];
  return candidates.find(existsSync) || null;
}

async function buildKernel(args) {
  const backend = args.backend || 'mock';
  const modelConfig = {
    backend,
    baseURL: args['base-url'] || undefined,
    apiKey: args['api-key'] || undefined,
    model: args.model || undefined,
    timeoutMs: args.timeout ? Number(args.timeout) * 1000 : undefined,
  };
  const model = createModel(modelConfig);

  const indexPath = findSkillsIndex(args['skills-index']);
  let skills = null;
  if (indexPath && !args['no-skills']) {
    skills = new SkillRouter({ indexPath });
    try { await skills.load(); } catch (e) { console.error(`[warn] 技能索引加载失败: ${e.message}`); skills = null; }
  }

  const dataDir = resolve(args['data-dir'] || join(__dir, '.data'));
  const workspace = resolve(args.workspace || process.cwd());

  const kernel = await FusionKernel.create({
    model,
    skills,
    dataDir: args['no-store'] ? undefined : dataDir,
    workspace,
    allowLinkOutside: !!args['allow-link-outside'],
    permissionMode: args['permission'] || 'auto',
    maxSteps: args['max-steps'] ? Number(args['max-steps']) : undefined,
    identity: args.identity || undefined,
  });

  return { kernel, skills, workspace, indexPath };
}

function printTrace(kernel) {
  for (const e of kernel.bus.log(200)) {
    const err = e.errors?.length ? `  ERR: ${e.errors.join(' | ')}` : '';
    console.log(`  · ${e.event}${err}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { kernel, skills, workspace, indexPath } = await buildKernel(args);

  if (args.help || args.h) {
    console.log(`fusion-agent — 总控 Agent 内核

选项：
  -p, --prompt <文本>       单次执行
  --interactive, -i         交互 REPL
  --json-lines              stdin 按行读 JSON {"message": "...", "sessionId"?: "..."}
  --backend <名>            mock | openai | ollama（默认 mock）
  --base-url <url>          OpenAI 兼容端点（OpenAI/Ark/硅基流动/DSH 均可）
  --api-key <key>           可选，缺省读 FUSION_API_KEY
  --model <名>              模型名
  --skills-index <path>     技能索引路径
  --no-skills               不加载技能
  --workspace <path>        工具可访问的工作区根（默认当前目录）
  --permission <档>         权限档位：strict=读写都要用户允许 / auto=读自动、写要允许（默认）/ loose=全自动
  --data-dir <path>         持久记忆目录
  --max-steps <n>           单回合最大步数（默认 12）
  --plan                    先出计划再执行
  --trace                   打印事件轨迹
  --json                    输出结构化 JSON

当前：模型后端=${kernel.model.name}  技能=${skills ? skills.count + ' 项' : '未加载'}  工作区=${workspace}`);
    return;
  }

  const wantJson = !!args.json;
  const planFirst = !!args.plan;
  const showTrace = !!args.trace;

  async function runOnce(text, session) {
    const r = await kernel.runTurn(session, text, { planFirst });
    if (wantJson) {
      console.log(JSON.stringify({ ok: r.ok, text: r.text, steps: r.steps, usage: r.usage, stopReason: r.stopReason, toolCalls: r.toolCalls, error: r.error }, null, 2));
    } else {
      console.log(r.text || (r.ok ? '' : `[失败] ${r.error}`));
      if (r.toolCalls) console.error(`\n[回合] 步数=${r.steps} 工具调用=${r.toolCalls} tokens=${r.usage.input}/${r.usage.output} 结束=${r.stopReason}`);
    }
    if (showTrace) printTrace(kernel);
    return r;
  }

  // 1) 单次执行
  const promptText = typeof args.p === 'string' ? args.p : typeof args.prompt === 'string' ? args.prompt : null;
  if (promptText) {
    const s = await kernel.createSession({ meta: { platform: 'cli', cwd: workspace } });
    const r = await runOnce(promptText, s);
    process.exitCode = r.ok ? 0 : 1;
    return;
  }

  // 2) stdin JSON 行（平台 sidecar）
  if (args['json-lines']) {
    const rl = createInterface({ input: process.stdin });
    const sessions = new Map();      // sid -> session（已建好）
    const pending = new Map();       // sid -> Promise（正在建）

    // 同一 sid 并发进来时必须复用同一个会话，否则两条消息各自建会话、
    // 记忆互不可见（实测踩过：第二条问"刚才列了几个"答出错误数字）
    async function getSession(sid) {
      const done = sessions.get(sid);
      if (done) return done;
      const building = pending.get(sid);
      if (building) return building;
      const p = kernel.createSession({ meta: { platform: 'sidecar', cwd: workspace } })
        .then((s) => { sessions.set(sid, s); pending.delete(sid); return s; })
        .catch((e) => { pending.delete(sid); throw e; });
      pending.set(sid, p);
      return p;
    }

    // 串行处理：readline 的 line 事件会连续触发，这里排队保证输出顺序与记忆一致
    let chain = Promise.resolve();
    rl.on('line', (line) => {
      chain = chain.then(async () => {
        line = line.trim();
        if (!line) return;
        let msg;
        try { msg = JSON.parse(line); } catch { console.log(JSON.stringify({ ok: false, error: 'invalid json' })); return; }
        const sid = msg.sessionId || 'default';
        const s = await getSession(sid);
        const r = await kernel.runTurn(s, String(msg.message ?? msg.text ?? ''), { planFirst });
        console.log(JSON.stringify({ sessionId: sid, ok: r.ok, text: r.text, error: r.error, steps: r.steps }));
      }).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
    });
    return;
  }

  // 3) 交互 REPL
  if (args.interactive || args.i || process.stdin.isTTY) {
    const s = await kernel.createSession({ meta: { platform: 'cli-repl', cwd: workspace } });
    console.log(`fusion-agent 交互模式（后端=${kernel.model.name}，技能=${skills ? skills.count : 0}，工作区=${workspace}）`);
    console.log('输入 /exit 退出，/clear 清空上下文，/trace 看轨迹，/usage 看用量，/facts 查看或写入长期事实（/facts 目标=做总控Agent）');
    console.log('执行中它可能停下来问你（补信息 / 求确认 / 求授权 / 请你动手），直接在同一行回答即可；回车=跳过。\n');
    const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
    rl.prompt();
    let closing = false;

    // 交互桥：Agent 停下来问人时，复用同一行终端。
    // 关键在 pendingAnswer：交互请求进来时占住下一行输入，不让它被当成新任务发出去。
    let pendingAnswer = null;
    const askLine = (label) => new Promise((res) => {
      pendingAnswer = res;
      rl.setPrompt(label);
      rl.prompt();
    });

    kernel.interaction.setBridge(async ({ kind, payload }) => {
      if (kind === KIND.ASK) {
        console.log(`\n[需要你补充] ${payload.question}`);
        if (payload.options?.length) {
          console.log(`  可选：${payload.options.join(' / ')}${payload.multiSelect ? '（多选用逗号分隔）' : ''}`);
        }
        const a = (await askLine('? ')).trim();
        if (!a) return { skipped: true, reason: 'empty_reply' };
        if (payload.options?.length && payload.multiSelect) {
          return { reply: a, selected: a.split(/[,，、]+/).map(s => s.trim()).filter(Boolean) };
        }
        return { reply: a };
      }
      if (kind === KIND.CONFIRM) {
        console.log(`\n[要你确认] ${payload.operation}`);
        if (payload.paths?.length) console.log(`  涉及：${payload.paths.join('、')}`);
        if (payload.consequence) console.log(`  风险：${payload.consequence}`);
        const a = (await askLine('  执行吗？(y/N) ')).trim().toLowerCase();
        return { allowed: a === 'y' || a === 'yes' };
      }
      if (kind === KIND.AUTHORIZE) {
        console.log(`\n[要你授权] 申请${payload.access === 'write' ? '读写' : '读取'}：`);
        for (const p of payload.paths) console.log(`  - ${p}`);
        const a = (await askLine('  同意全部？(Y/n) ')).trim().toLowerCase();
        return a === 'n' || a === 'no' ? { allowed: false } : { allowed: true, paths: payload.paths };
      }
      // takeover
      console.log(`\n[需要你动手] ${payload.prompt}`);
      const a = (await askLine('  完成后回车；跳过请输入 s：')).trim().toLowerCase();
      return a === 's' ? { skipped: true } : { completed: true };
    });

    rl.on('line', async (line) => {
      // 这一行是在回答 Agent 的提问，不是新任务
      if (pendingAnswer) {
        const resolve = pendingAnswer;
        pendingAnswer = null;
        rl.setPrompt('> ');
        resolve(line);
        return;
      }
      const t = line.trim();
      if (!t) { rl.prompt(); return; }
      if (t === '/exit') {
        // 先落盘再退：持久 KV 是 200ms 定时写，直接 exit 会丢最近的写入
        closing = true;
        try { await (kernel.store?.close?.() ?? kernel.store?.flush?.()); } catch (e) { console.error(`[warn] 落盘失败: ${e.message}`); }
        rl.close();
        return;
      }
      if (t === '/clear') { await kernel.compact(s, { keepRecent: 0 }); console.log('[已清空]'); rl.prompt(); return; }
      if (t === '/trace') { printTrace(kernel); rl.prompt(); return; }
      if (t === '/usage') { console.log(JSON.stringify(s.memory.usage)); rl.prompt(); return; }
      if (t === '/facts' || t.startsWith('/facts ')) {
        const rest = t.slice(6).trim();
        if (!rest) {
          console.log(JSON.stringify(kernel.state.get('facts', { ns: `session:${s.id}`, fallback: {} }), null, 2));
        } else {
          const facts = {};
          for (const pair of rest.split(/\s+/)) {
            const i = pair.indexOf('=');
            if (i > 0) facts[pair.slice(0, i)] = pair.slice(i + 1);
          }
          kernel.setFacts(s, { ...kernel.state.get('facts', { ns: `session:${s.id}`, fallback: {} }), ...facts });
          console.log(`[已写入长期事实] ${Object.keys(facts).join(', ')}`);
        }
        rl.prompt(); return;
      }
      try { await runOnce(t, s); } catch (e) { console.error(`[错误] ${e.message}`); }
      rl.prompt();
    });
    rl.on('close', () => {
      // 关终端时把还挂着的提问解开，否则回合永远等不到答复
      if (pendingAnswer) { const r = pendingAnswer; pendingAnswer = null; r(''); }
      console.log('\n[退出]');
      // 不再硬 exit(0)：让进行中的落盘自然完成，未 unref 的句柄会等它
      if (!closing) { try { kernel.store?.close?.(); } catch { /* 退出路径不阻断 */ } }
    });
    return;
  }

  console.log('未指定动作。用 --help 查看用法。');
}

main().catch(err => { console.error(`致命错误: ${err?.stack || err}`); process.exit(1); });
