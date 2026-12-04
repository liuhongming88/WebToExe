// 行级 diff：给定新旧文本，返回带 +/- 标记的行数组与统计。
// 采用前后缀法（最长公共前缀/后缀），中间段按行数组差分；maxLines 限制输出规模。

export function lineDiff(oldText, newText, { maxLines = 200 } = {}) {
  const a = String(oldText ?? '').split(/\n/);
  const b = String(newText ?? '').split(/\n/);
  // 找公共前缀
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const prefix = i;
  // 找公共后缀
  let j = 0;
  while (j < a.length - prefix && j < b.length - prefix && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const suffix = j;

  const oldMid = a.slice(prefix, a.length - suffix);
  const newMid = b.slice(prefix, b.length - suffix);

  const lines = [];
  let added = 0, removed = 0;
  for (let k = 0; k < prefix; k++) lines.push({ type: 'context', text: a[k] });
  for (const t of oldMid) { lines.push({ type: 'removed', text: t }); removed++; }
  for (const t of newMid) { lines.push({ type: 'added', text: t }); added++; }
  for (let k = 0; k < suffix; k++) lines.push({ type: 'context', text: a[prefix + oldMid.length + k] });

  let truncated = false;
  let out = lines;
  if (out.length > maxLines) {
    out = out.slice(0, maxLines);
    truncated = true;
  }
  return { lines: out, added, removed, truncated, total: lines.length };
}

export default { lineDiff };
