// 多会话并发提交守卫的纯逻辑（供 CLI 与单测共用）。
//
// 背景：同一工作区常有多个会话并行改代码，`git add -A` 式提交会把别人的在途改动一起带走，
// 或者反过来：自己的改动混进别人的提交。仓库约定「显式列文件」，但约定靠人记不住，
// 这里把判定做成纯函数 + pre-commit 钩子，把「一锅端」和「扫到别人文件」当场拦下。

/** 阈值：超过即视为「没看就全量提交」，需要显式 --allow-large 放行 */
export const GUARD_LIMITS = { maxFiles: 40, maxLines: 2500 };

/**
 * 找出被**其他会话**声明在途、且本次也要提交的文件。
 *
 * 两个会话都改了同一文件时同样算冲突：合并后的内容里必然混着别人的改动。
 * @param {string[]} stagedFiles 本次暂存的文件（仓库相对路径，/ 分隔）
 * @param {Record<string, { files?: string[] }>} claims 会话声明表
 * @param {string} mySessionId 当前会话 id
 */
export function collectForeignFiles(stagedFiles, claims, mySessionId) {
  const mine = new Set(stagedFiles);
  const foreign = new Set();
  for (const [sid, entry] of Object.entries(claims ?? {})) {
    if (sid === mySessionId) continue;
    for (const f of entry?.files ?? []) {
      if (mine.has(f)) foreign.add(f);
    }
  }
  return [...foreign];
}

/**
 * 提交守卫判定（纯函数）。
 * @returns {{ level: "ok"|"warn"|"block", reasons: string[], foreign: string[], unclaimed: string[] }}
 */
export function evaluateCommit({
  stagedFiles = [],
  stagedLines = 0,
  myFiles = [],
  foreignFiles = [],
  allowLarge = false,
  allowUnclaimed = false,
} = {}) {
  const reasons = [];
  const foreign = [...foreignFiles];
  let level = "ok";

  if (stagedFiles.length === 0) {
    return { level, reasons: ["没有暂存文件，无需检查"], foreign, unclaimed: [] };
  }

  // ① 大批量：多半是 git add -A 把别人的在途改动一起带上了
  const tooManyFiles = stagedFiles.length > GUARD_LIMITS.maxFiles;
  const tooManyLines = stagedLines > GUARD_LIMITS.maxLines;
  if (tooManyFiles || tooManyLines) {
    const msg = `一次提交 ${stagedFiles.length} 个文件 / ${stagedLines} 行（阈值 ${GUARD_LIMITS.maxFiles} / ${GUARD_LIMITS.maxLines}）`;
    if (allowLarge) {
      reasons.push(`${msg}，已用 --allow-large 显式放行`);
    } else {
      level = "block";
      reasons.push(`${msg}：疑似整目录提交，请显式列文件；确认无误加 --allow-large`);
    }
  }

  // ② 跨会话：别人的在途文件绝不能被本会话提交
  if (foreign.length) {
    level = "block";
    reasons.push(`以下文件被其他会话声明在途，禁止提交：${foreign.join(", ")}`);
  }

  // ③ 未声明：本会话声明过文件时，暂存里出现声明外文件要提醒
  const unclaimed = myFiles.length ? stagedFiles.filter((f) => !myFiles.includes(f)) : [];
  if (unclaimed.length && !allowUnclaimed) {
    if (level !== "block") level = "warn";
    reasons.push(
      `以下文件不在本会话声明内（可能是别的会话的改动）：${unclaimed.join(", ")}；确认无误加 --allow-unclaimed`,
    );
  }

  if (!reasons.length) reasons.push("暂存范围符合会话声明");
  return { level, reasons, foreign, unclaimed };
}
