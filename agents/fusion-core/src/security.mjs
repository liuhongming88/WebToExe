// 安全分类：把 shell 命令 / 工具调用分成 safe / moderate / dangerous 三档。
// 镜像 Codebuff 的 security.mjs，但用 ESM + 中文理由，供 fusion-core 的 run_command 与权限门使用。

const DANGER_PATTERNS = [
  { re: /\brm\s+-[rf]+\b/, reason: '递归/强制删除' },
  { re: /\bdel\s+\/[sfq]/i, reason: '强制删除' },
  { re: /\brmdir\s+\/s/i, reason: '递归删除目录' },
  { re: /\bformat\b/i, reason: '格式化磁盘' },
  { re: /\bdd\s+if=/i, reason: 'dd 写盘' },
  { re: /\bmkfs\b/i, reason: '创建文件系统' },
  { re: />\s*\/dev\/(sd|hd|nvme|disk)/i, reason: '写入块设备' },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: '关机/重启' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh|pwsh|powershell)/i, reason: '远程脚本直接执行' },
  { re: /\bgit\s+push\b.*--force/i, reason: '强制推送' },
  { re: /\bgit\s+reset\s+--hard/i, reason: '硬重置' },
  { re: /\bchmod\s+-R\s+777\b/, reason: '全放开权限' },
  { re: /\bsudo\b/, reason: '提权' },
];

const MODERATE_PATTERNS = [
  { re: /\brm\b/, reason: '删除文件' },
  { re: /\bmv\b/, reason: '移动/重命名' },
  { re: /\bcp\b/, reason: '复制' },
  { re: /\bmkdir\b/, reason: '创建目录' },
  { re: /\btouch\b/, reason: '创建文件' },
  { re: /\bchmod\b/, reason: '修改权限' },
  { re: /\bchown\b/, reason: '修改所有者' },
  { re: /\bnpm\s+(install|uninstall|update)/i, reason: '修改依赖' },
  { re: /\bpip\s+(install|uninstall)/i, reason: '修改依赖' },
  { re: /\bgit\s+(commit|merge|rebase|checkout|branch\s+-D)/i, reason: 'git 写操作' },
  { re: /\b(gcc|g\+\+|clang|rustc|go\s+build|python\s+-m\s+build|npm\s+run\s+build|cargo\s+build)\b/i, reason: '编译构建' },
];

export function dangerOf(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return { level: 'safe', reason: '空命令' };
  for (const p of DANGER_PATTERNS) {
    if (p.re.test(cmd)) return { level: 'dangerous', reason: p.reason };
  }
  for (const p of MODERATE_PATTERNS) {
    if (p.re.test(cmd)) return { level: 'moderate', reason: p.reason };
  }
  return { level: 'safe', reason: '只读/查询' };
}

export const isWriteTool = (name) => /^(fs_write|fs_edit|apply_patch|run_command|fs_delete|fs_move)$/i.test(String(name || ''));

/**
 * 爆炸半径评分：把命令的潜在影响范围量化为 0-100 分，供权限门/沙箱决策。
 * 分数越高越危险；level: low(<40) / medium(40-69) / high(>=70)。
 */
export function blastRadius(command) {
  const d = dangerOf(command);
  const cmd = String(command || '').trim();
  let score = d.level === 'dangerous' ? 75 : d.level === 'moderate' ? 40 : 10;
  const reasons = [d.reason];
  if (/\brm\s+-[rf]+\b/.test(cmd)) { score = Math.min(100, score + 15); reasons.push('递归删除'); }
  if (/\*\*/.test(cmd) || /\s\*\s/.test(cmd)) { score = Math.min(100, score + 5); reasons.push('通配符范围'); }
  if (/\|\s*(sh|bash|zsh|pwsh|powershell)/i.test(cmd)) { score = Math.min(100, score + 20); reasons.push('管道执行'); }
  if (/\bsudo\b/.test(cmd)) { score = Math.min(100, score + 10); reasons.push('提权'); }
  if (/--force/.test(cmd)) { score = Math.min(100, score + 8); reasons.push('强制'); }
  const level = score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
  return { score, level, reasons };
}

export const READONLY_ALLOWED = new Set(['fs_list', 'fs_read', 'fs_search', 'git_info', 'glob', 'fs_stat']);

export function readonlyAllowed(name, readOnly) {
  if (!readOnly) return true;
  return READONLY_ALLOWED.has(String(name || ''));
}

export default { dangerOf, isWriteTool, readonlyAllowed, READONLY_ALLOWED, blastRadius };
