// Agent 级细分权限：action × resource(glob) × effect，后写的规则覆盖先写的。
//
// 为什么要这一层：
//   工具层的权限门只能管"这个工具开不开"，管不了"这个工具在哪些资源上开"。
//   而子代理真正需要的是资源级约束——比如只读探查员可以读代码，但不能读 *.env；
//   规划员可以写，但只能写 plan 目录。这类约束放在 agent 定义里最自然。
//
// 与工具层的关系（重要）：
//   这一层只做收紧，不做放宽。工具层已经 deny 的，这里 allow 也不会放行。
//   没有写规则 = 不放行（安全默认与全局 gate 一致）。

export const EFFECT = Object.freeze({ ALLOW: 'allow', ASK: 'ask', DENY: 'deny' });
const EFFECTS = new Set([EFFECT.ALLOW, EFFECT.ASK, EFFECT.DENY]);

/** 动作面：对齐主流 agent 框架（opencode 的 13 种），另加我们自己的 tool/mcp */
export const ACTIONS = Object.freeze([
  '*', 'read', 'write', 'edit', 'shell', 'grep', 'glob',
  'webfetch', 'websearch', 'subagent', 'external_directory',
  'skill', 'question', 'browser', 'mcp', 'tool',
]);

const GLOB_CACHE = new Map();

/** glob → 正则。`*` 跨路径匹配（`*.env` 要能命中 a/b/.env），`?` 单字符 */
export function globToRegExp(pattern) {
  const key = String(pattern ?? '*');
  if (GLOB_CACHE.has(key)) return GLOB_CACHE.get(key);
  const p = key.replace(/\\/g, '/');
  let body = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') body += '.*';
    else if (c === '?') body += '.';
    else body += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const re = new RegExp(`^${body}$`);
  GLOB_CACHE.set(key, re);
  return re;
}

export function matchResource(pattern, resource) {
  const res = String(resource ?? '*').replace(/\\/g, '/');
  return globToRegExp(pattern).test(res);
}

/** 校验并规范化规则数组；写错就当场报错，不要留到运行时才发现 */
export function normalizePermissions(list) {
  if (list == null) return null;
  if (!Array.isArray(list)) throw new Error('agent.permissions 必须是数组');
  return list.map((r, i) => {
    if (!r || typeof r !== 'object') throw new Error(`agent.permissions[${i}] 不是对象`);
    const action = String(r.action ?? '').trim();
    if (!action) throw new Error(`agent.permissions[${i}].action 必填`);
    const effect = String(r.effect ?? '').trim();
    if (!EFFECTS.has(effect)) throw new Error(`agent.permissions[${i}].effect 只能是 allow/ask/deny`);
    return { action, resource: String(r.resource ?? '*'), effect };
  });
}

/**
 * 求值：按顺序扫，后面的规则覆盖前面的；一条都没命中 = deny。
 * @returns {{decision:string, rule:string, matched:object|null}}
 */
export function resolvePermission(permissions, action, resource) {
  const list = Array.isArray(permissions) ? permissions : [];
  const act = String(action ?? '*');
  let decision = EFFECT.DENY;
  let rule = 'default-deny';
  let matched = null;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (p.action !== act && p.action !== '*') continue;
    if (!matchResource(p.resource, resource)) continue;
    decision = p.effect;
    rule = `#${i + 1} ${p.action}:${p.resource}=${p.effect}`;
    matched = p;
  }
  return { decision, rule, matched };
}

const TOOL_ACTION = Object.freeze({
  fs_list: 'read', fs_read: 'read', read: 'read',
  fs_write: 'write', write: 'write',
  fs_edit: 'edit', edit: 'edit', patch: 'edit',
  shell: 'shell', bash: 'shell', exec: 'shell', run: 'shell',
  grep: 'grep', glob: 'glob', find: 'glob',
  webfetch: 'webfetch', fetch_url: 'webfetch', http: 'webfetch',
  websearch: 'websearch', search: 'websearch',
  user_ask: 'question', user_confirm: 'question', user_select: 'question', ask: 'question',
  agent: 'subagent', agent_spawn: 'subagent', subagent: 'subagent',
  skill_read: 'skill', skill_load: 'skill', skill: 'skill',
  browser: 'browser',
  mcp: 'mcp', mcp_call: 'mcp',
});

/** 工具名 → 动作。未知工具归到 tool，可用 `*` 规则兜住 */
export function actionOfTool(toolName) {
  return TOOL_ACTION[String(toolName ?? '')] || 'tool';
}

/** 从工具入参里取"资源"，取不到按 `*` 处理 */
export function resourceOfInput(input) {
  if (!input || typeof input !== 'object') return '*';
  const keys = ['path', 'file', 'filePath', 'dir', 'cwd', 'cmd', 'command', 'url', 'query', 'skill', 'name'];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v) return v;
  }
  return '*';
}

/** 把只声明了 tools 白名单的老式 spec 折算成等价规则：列出的放行，其余靠默认 deny */
export function permissionsFromTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const perms = [];
  for (const t of tools) {
    const act = actionOfTool(t);
    if (!perms.some(p => p.action === act)) perms.push({ action: act, resource: '*', effect: EFFECT.ALLOW });
  }
  // 不追加 `*:* deny`：默认就是 deny，追加了写在最后反而会把上面的 allow 覆盖掉
  return perms;
}

/** 一句话描述，供诊断与提示使用 */
export function describePermissions(permissions) {
  if (!Array.isArray(permissions) || permissions.length === 0) return '无 agent 级限制';
  return permissions.map(p => `${p.action}:${p.resource}=${p.effect}`).join(' → ');
}
