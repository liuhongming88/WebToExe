/**
 * A 级命门写入守卫（前端半边）＋ B 级变更台账。
 *
 * 分工：
 * - 这里维护「本轮 read_file 读过哪些文件」与「本轮有哪些变更」，随任务重置；
 * - 真正拦写入的动作在 Rust 落盘层（`commands/write_guard.rs` + `write_code`/`write_text_file`），
 *   前端只负责把已读清单透传过去，并在覆盖命门文件时往终端打红字。
 *
 * 为什么前端也要记一份：落盘层看不到对话过程，只能靠调用方声明「我读过了」；
 * 前端是唯一知道模型本轮是否真的 read_file 过的地方。
 */

/** 命门文件（写入前必须 read_file 确认现状）——与 Rust 侧 `is_guard_file` 口径保持一致 */
const GUARD_PATTERNS: RegExp[] = [
  /^src\/main\.[a-z0-9]+$/i,
  /^src\/index\.html$/i,
  /^index\.html$/i,
  /^package\.json$/i,
  /^cargo\.toml$/i,
  /^src-tauri\/cargo\.toml$/i,
  /^src-tauri\/tauri\.conf\.json$/i,
  /^vite\.config\.[jt]s$/i,
];

/** 归一化相对路径（去掉 ./、反斜杠、首尾斜杠），与 Rust `normalize_rel` 一致 */
export function normalizeRel(path: string): string {
  return path
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/** 是否命门文件（备份类文件 .bak 不算，避免守卫误伤备份自身） */
export function isGuardFile(path: string): boolean {
  const rel = normalizeRel(path);
  if (!rel || /\.bak$/i.test(rel)) return false;
  return GUARD_PATTERNS.some((re) => re.test(rel));
}

// 本轮已读集合 / 本轮变更台账（模块级，随任务重置）
const readSet = new Set<string>();
interface ChangeRecord {
  path: string;
  kind: "create" | "overwrite" | "append";
  backup?: string;
}
let changes: ChangeRecord[] = [];

/** 任务开始时清空（前端每次进新一轮任务都要调） */
export function resetWriteGuard(): void {
  readSet.clear();
  changes = [];
}

/** read_file 成功读取后记账（同一轮内覆盖命门文件就靠这份清单放行） */
export function noteRead(path: string): void {
  const rel = normalizeRel(path);
  if (rel) readSet.add(rel);
}

/** 本轮读了哪些文件（透传给 Rust `read_paths`） */
export function guardedReadPaths(): string[] {
  return Array.from(readSet);
}

/** 本轮是否已经读过该文件 */
export function hasRead(path: string): boolean {
  return readSet.has(normalizeRel(path));
}

/** 写成功/失败后记账（B 级变更台账） */
export function noteChange(
  path: string,
  kind: ChangeRecord["kind"],
  backup?: string | null,
): void {
  const rel = normalizeRel(path);
  if (!rel) return;
  const hit = changes.find((c) => c.path === rel);
  if (hit) {
    // 同一文件重复写：保留「覆盖」这个更强的语义（新建后再覆盖也算覆盖）
    if (kind === "overwrite" || hit.kind === "create") hit.kind = kind === "create" ? hit.kind : kind;
    if (backup) hit.backup = backup;
    return;
  }
  changes.push({ path: rel, kind, backup: backup ?? undefined });
}

/** 命门覆盖的红字警告（进终端，醒目） */
export function guardWarning(path: string, backup?: string | null): string {
  const rel = normalizeRel(path);
  const tail = backup ? `已强制备份：${backup}` : "备份失败，仅快照可回滚";
  return `[GUARD] ⚠ 命门文件被覆盖：${rel}（本轮已 read_file，放行；${tail}）`;
}

/** 本轮有变更吗 */
export function hasChanges(): boolean {
  return changes.length > 0;
}

/**
 * B 级收尾清单：一次任务成功（或失败熔断）后打印到终端。
 * 形如：`📋 本轮变更 3 项 ─ 🟢 写入: hello.c、🔴 覆盖: src/main.cpp（备份 main.cpp.bak）`
 */
export function changeSummary(): string {
  if (!changes.length) return "📋 本轮变更：0 项（磁盘未改动）";
  const icon = { create: "🟢 写入", overwrite: "🔴 覆盖", append: "🟡 追加" } as const;
  const body = changes
    .map((c) => {
      const label = `${icon[c.kind]}: ${c.path}`;
      return c.backup ? `${label}（备份 ${c.backup.split(/[\\/]/).pop()}）` : label;
    })
    .join("、");
  return `📋 本轮变更 ${changes.length} 项 ─ ${body}`;
}

/** 取走并清空台账（终端只打一次，避免重复刷屏） */
export function takeChangeSummary(): string {
  const out = changeSummary();
  changes = [];
  return out;
}

/** 仅供测试：查看当前台账快照 */
export function peekChanges(): ChangeRecord[] {
  return changes.map((c) => ({ ...c }));
}
