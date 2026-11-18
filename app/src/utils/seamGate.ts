// Pre-agreed seams 前置确认（融入 mattpocock/skills 的 tdd「test only at pre-agreed seams」）。
//
// 思想：写类工具（尤其改源码）执行前，先把「准备在哪个接缝动手」摆给用户看并确认，
// 而不是模型悄悄改完再告知。这让「在哪改、改哪几个文件」成为执行前的一次显式约定。
//
// 落地边界（遵循既有安全体系，不另造轮子）：
// - 复用 toolRegistry 现有的黄卡 gate（checkPermissionGate + ctx.confirmToolRun）；
// - 不碰 Rust security/gate.rs 的 PendingOp+oneshot（那是 Rust 命令内 await 专用，前端 tool_calls 拿不到 token）；
// - 纯函数、零依赖，测试环境可直接跑。

export type RunPermissionLevel = "manual" | "auto" | "full";

/** 从工具参数里抽出的「接缝」摘要，展示在黄卡上供用户确认 */
export interface SeamNote {
  /** 一句话说明将在哪里动手 */
  label: string;
  /** 目标文件/范围列表（去噪、去重） */
  targets: string[];
  /** 变更块数（补丁场景） */
  changeCount: number;
}

/**
 * 从工具调用参数提取接缝摘要。
 * 覆盖 write_file / apply_patch / apply_self_patch / delete_entry / move_file 等写类工具。
 */
export function extractSeam(toolName: string, args: Record<string, unknown>): SeamNote {
  const targets: string[] = [];
  const pushTarget = (v: unknown) => {
    if (typeof v === "string" && v.trim()) {
      const t = v.trim().replace(/\\/g, "/");
      if (!targets.includes(t)) targets.push(t);
    }
  };
  pushTarget(args.path);
  pushTarget(args.file);
  pushTarget(args.entryPath);
  pushTarget(args.target);
  if (Array.isArray(args.paths)) (args.paths as unknown[]).forEach(pushTarget);
  if (Array.isArray(args.files)) (args.files as unknown[]).forEach(pushTarget);

  // 补丁块数：SEARCH/REPLACE 里的 "<<<<<<< SEARCH" 或 "@@" 出现次数
  let changeCount = 0;
  const patch = typeof args.patch === "string" ? args.patch : typeof args.content === "string" ? args.content : "";
  if (patch) {
    const blocks = patch.match(/<<<<<<<\s*SEARCH|^\s*@@/gm);
    changeCount = blocks ? blocks.length : 1;
  }

  const verbMap: Record<string, string> = {
    write_file: "写入文件",
    apply_patch: "打补丁",
    apply_self_patch: "修改平台自身源码",
    delete_entry: "删除",
    move_file: "移动文件",
  };
  const verb = verbMap[toolName] ?? "变更";
  const where = targets.length ? targets.slice(0, 3).join("、") : "（参数中未标明路径）";
  const label =
    changeCount > 0
      ? `${verb}：${where}（${changeCount} 处改动）`
      : `${verb}：${where}`;
  return { label, targets, changeCount };
}

/**
 * 是否需要对「接缝」做执行前确认。
 * - full：用户已授予完全访问，尊重授权、不打断；
 * - manual：既有 gate 本就会弹（medium+high），无需 seam 额外触发；
 * - auto：默认只 high 弹黄卡——带 requiresSeam 的工具在此模式下**额外**提升为需确认，
 *         这正是「预先约定接缝」的落点。
 */
export function needsSeamConfirm(
  requiresSeam: boolean,
  level: RunPermissionLevel,
): boolean {
  return requiresSeam && level === "auto";
}

/** 黄卡确认提示文案（供前端 confirmToolRun 展示；这里生成纯文本，UI 层可直接用） */
export function seamConfirmPrompt(note: SeamNote): string {
  return `执行前请确认改动接缝：${note.label}。`;
}
