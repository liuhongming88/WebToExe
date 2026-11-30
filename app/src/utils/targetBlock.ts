// 平台输入框附加的「本次操作目标」区块（DevTerminal 的 ＋ 胶囊）：
// 它只声明本次请求作用于哪个目录/文件，**不是用户需求本身**。
//
// 为什么单独抽出来：该区块的护栏文案里带「当前构建项目」等字样，
// 如果直接拿整段文本去做意图判定，会把「理解项目并生成大屏」误判成
// 「构建（已有项目直接编译）」，进而编译上一轮的旧产物（真机 2026-11-30 张冠李戴）。
export const TARGET_BLOCK_MARKER = "【本次操作目标】";

/** 去掉「本次操作目标」及其后内容，返回用户原话（只用于意图判定 / 需求理解）。 */
export function stripTargetBlock(raw: string): string {
  const text = String(raw || "");
  const cut = text.indexOf(TARGET_BLOCK_MARKER);
  return (cut >= 0 ? text.slice(0, cut) : text).trim();
}

/** 取出「本次操作目标」区块原文（含标记）；没有则返回空串。 */
export function targetBlockOf(raw: string): string {
  const text = String(raw || "");
  const cut = text.indexOf(TARGET_BLOCK_MARKER);
  return cut >= 0 ? text.slice(cut) : "";
}
