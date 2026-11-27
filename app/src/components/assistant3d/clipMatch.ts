// 动画名匹配（纯函数，无 three 依赖，便于单测）
//
// 不同 3D 资产的动画命名风格差异极大：
//   three.js 示例：Idle / Walking / Wave / ThumbsUp
//   Mixamo 导出：idle / run / walk / headShake / sad_pose
// 所以按「精确优先 → 包含兜底」两级匹配，避免动作名写死导致某个形态只剩静态站姿。

export function pickClipName(names: readonly string[], candidates: readonly string[]): string | null {
  if (!names.length || !candidates.length) return null;

  for (const c of candidates) {
    const hit = names.find((n) => n.toLowerCase() === c.toLowerCase());
    if (hit) return hit;
  }

  for (const c of candidates) {
    const cl = c.toLowerCase();
    const hit = names.find((n) => n.toLowerCase().includes(cl));
    if (hit) return hit;
  }

  return null;
}
