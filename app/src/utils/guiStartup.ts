// V8.6 GUI 启动判定：进程活着 ≠ 软件起来了。
//
// 背景：GUI 插件 runExe 返回 { launched, pid } 只说明进程 spawn 成功；
// Electron / Qt / 大型程序常见「进程在、窗口还没出」，甚至白屏。这里用既有
// capture_window_pixels（UIA 找窗 + 采样像素）做一次确定性判定：
//   找到窗口 + 非空白 = 启动成功；找不到 / 白屏 / 黑屏 = 明确告警，不报成功。
import type { WindowPixels } from "../api/invoke";

export interface GuiStartupVerdict {
  ok: boolean;
  note: string;
}

/**
 * @param pid 进程 id（<=0 表示插件没返回 pid）
 * @param px  等待后的窗口像素采样；null = 判定通道不可用（命令失败）
 * @param waitedMs 实际等待时长（用于说明）
 */
export function judgeGuiStartup(
  pid: number,
  px: WindowPixels | null,
  waitedMs: number,
): GuiStartupVerdict {
  const secs = `${Math.round(waitedMs / 100) / 10}s`;
  if (!pid) {
    return { ok: true, note: "进程已启动（未返回 pid，跳过窗口渲染判定）" };
  }
  if (!px) {
    return { ok: true, note: `进程已启动（pid=${pid}，窗口渲染判定不可用）` };
  }
  if (!px.found) {
    return {
      ok: false,
      note: `进程在运行（pid=${pid}），但 ${secs} 内没有出现可见窗口——可能仍在加载，或程序启动失败`,
    };
  }
  if (px.isBlank) {
    const kind = px.pureWhite ? "白屏" : px.pureBlack ? "黑屏" : "单色/近空白";
    return {
      ok: false,
      note: `进程在运行（pid=${pid}），窗口 ${px.width}×${px.height} 但处于${kind}——可能还在渲染，或界面启动异常`,
    };
  }
  return {
    ok: true,
    note: `GUI 启动成功（pid=${pid}，窗口 ${px.width}×${px.height}，采样 ${px.uniqueColors} 色）`,
  };
}
