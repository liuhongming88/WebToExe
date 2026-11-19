// 运行探针：编译成功后短时启动 exe，捕获输出并分级判定。
//
// 智能探针（P4）：Rust 侧保持 stdin 打开、不预置回车，3 秒超时后静默 Kill。
// 分级规则（控制台游戏必须等输入，超时不能一律判错）：
// 1) 退出码非 0            → 运行时错误（崩溃/异常退出），触发回传修复
// 2) 输出含乱码特征        → 编码错误，触发回传修复
// 3) 超时且有正常 stdout    → 已启动并等待交互（如「请输入」「按 1 开始」），判定成功
// 4) 超时且完全无输出       → 疑似死循环/卡死，判定失败并回传修复
// 5) 超时无 stdout 但有 stderr → 疑似崩溃/异常，判定失败并回传修复
import { defineStore } from "pinia";
import { api, errMsg, type WindowPixels } from "../api/invoke";
import { useLogStore } from "./log";

/**
 * 常见乱码/脏输出特征：
 * - 替换字符 U+FFFD（from_utf8_lossy 产物）
 * - 经典 GBK 乱码：锟斤拷 / 烫烫烫 / 屯屯屯 / 锘匡
 * - UTF-8 被按 GBK 解码的典型汉字：鎵（UTF-8「手」的首字节误解）、绠€、闅惧害、寮€濮?
 * - Linux ANSI 转义序列（\x1b[…）：Windows 控制台不解析，会原样打印成「←[2J」
 */
const MOJIBAKE =
  /(锟斤拷|烫烫烫|屯屯屯|锘匡|鎵|绠€|闅惧害|鍒囨崲|閫€鍑|\uFFFD|\u001b\[[0-9;]*[A-Za-z]|\[\d+;\d+m)/;

/** 控制字符（除 \r\n\t）占比过高也视为乱码 */
function controlRatio(text: string): number {
  if (!text) return 0;
  let bad = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) bad++;
  }
  return bad / text.length;
}

export interface ProbeReport {
  ok: boolean;
  /** 判错时给网页的修复提示；成功时是简短说明 */
  reason: string;
  output: string;
  timedOut: boolean;
  exitCode: number | null;
  /** 是否检测到交互提示并自动发送了回车/预设输入 */
  interactive?: boolean;
  /** 异常秒退（缺少主循环）：0.5 秒内退出且无任何输出 */
  instantExit?: boolean;
  /** 模块四 · 深度探针：GUI 分支下抓到的窗口像素（非 GUI 或未开启时 undefined） */
  pixels?: WindowPixels;
  /** 模块四 · 子进程 pid（0 = 未拿到） */
  pid?: number;
}

/** EOF 空转特征：同一行被重复输出（cin 读失败后死循环刷屏）≥20 次 */
function repeatedLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 4);
  if (lines.length < 20) return null;
  const count = new Map<string, number>();
  for (const l of lines) {
    const n = (count.get(l) ?? 0) + 1;
    if (n >= 20) return l.slice(0, 80);
    count.set(l, n);
  }
  return null;
}

export const useRuntimeStore = defineStore("runtime", {
  state: () => ({
    probing: false,
    /** 探针交互输入序列：留空时默认发送回车；支持直接粘贴多行（如 1\n2） */
    probeInput: "",
  }),
  actions: {
    looksGarbled(text: string): boolean {
      return MOJIBAKE.test(text) || (text.length >= 40 && controlRatio(text) > 0.05);
    },

    async probe(
      path: string,
      timeoutMs = 3000,
      input?: string,
      gui = false,
      launcher = false,
    ): Promise<ProbeReport> {
      const log = useLogStore();
      this.probing = true;
      // 面板里输入的字面量 \n 也按换行处理；只有空白时交回后端默认回车
      const raw = (input ?? this.probeInput).replace(/\\n/g, "\n");
      const seq = raw.trim() ? raw : undefined;
      log.push("BUILD", `🧪 运行探针：启动 exe（${Math.round(timeoutMs / 1000)} 秒超时）…`);
      try {
        const r = await api.runExeProbe(path, timeoutMs, seq, gui, launcher);
        const out = `${r.stdout}${r.stderr}`;
        const tail = out.trim().slice(-800);
        const base = {
          output: out,
          timedOut: r.timedOut,
          exitCode: r.exitCode,
          interactive: r.interactive,
          instantExit: r.instantExit,
          pid: r.pid,
          ...(r.pixels ? { pixels: r.pixels } : {}),
        };
        if (r.inputSent) {
          log.push(
            "BUILD",
            `检测到交互提示，已自动发送${seq ? `「${seq.replace(/\r?\n/g, "\\n")}」` : "回车"}继续运行…`,
            "ok",
          );
        }
        // G07 产物探活证据：窗口标题能证明「GUI 程序确实画出了窗口」，而不只是没崩
        if (r.windowTitle) {
          log.push("BUILD", `🪟 产物窗口：${r.windowTitle}`, "info");
        }

        if (r.exitCode !== null && r.exitCode !== 0) {
          log.push("BUILD", `❌ 运行异常：退出码 ${r.exitCode}`, "err");
          return {
            ok: false,
            reason: `程序异常退出（退出码 ${r.exitCode}）。${tail ? "\n程序输出：\n" + tail : ""}`,
            ...base,
          };
        }
        if (this.looksGarbled(out)) {
          log.push("BUILD", "❌ [PROBE_GARBLED] 运行输出检测到乱码或 ANSI 转义符", "err");
          return {
            ok: false,
            reason:
              "[PROBE_GARBLED] 程序输出包含乱码或 Linux ANSI 转义符（Windows 控制台不解析，会原样打印）。"
              + "\n修复要求：1) 在 int main() 第一行调用 SetConsoleOutputCP(CP_UTF8); SetConsoleCP(CP_UTF8);（不要用 chcp）并在顶部 #include <windows.h> 与 <cstdlib>；"
              + "2) 删除所有 \\x1b[...] 转义序列，清屏改用 system(\"cls\")；"
              + "3) 所有中文字符串统一使用 UTF-8。"
              + `\n程序输出：\n${tail}`,
            ...base,
          };
        }
        // EOF 空转：读 stdin 失败后死循环刷屏（输出顶到上限或同一行刷屏）
        const spam = out.length >= 60 * 1024 ? "输出量异常（疑似死循环刷屏）" : repeatedLine(out);
        if (spam) {
          log.push("BUILD", "❌ 检测到疑似输入处理死循环（刷屏输出）", "err");
          return {
            ok: false,
            reason:
              "程序在读取输入失败后疑似陷入死循环并疯狂刷屏输出（通常是 cin 读到 EOF 后没有退出循环）。"
              + `\n刷屏内容：${spam}\n请在读取输入失败（cin 为 false / EOF）时正确退出循环，重新输出完整代码。`,
            ...base,
          };
        }
        // 秒退瞒报：退出码 0 但运行不足 0.5 秒且完全没有输出，不能算成功。
        // 例外：H5 套壳的 exe 是「启动器」—— 释放页面后交给浏览器，自己立刻退出是设计行为。
        if (r.instantExit && launcher) {
          log.push("BUILD", "✅ 启动器已唤起浏览器（页面已投递，启动器按设计退出）", "ok");
          return { ok: true, reason: "启动器已唤起浏览器打开页面", ...base };
        }
        if (r.instantExit) {
          log.push("BUILD", "❌ [PROBE] 异常秒退（可能缺少主循环）", "err");
          return {
            ok: false,
            reason:
              "[PROBE] ❌ 异常秒退（可能缺少主循环）：程序运行不足 0.5 秒且没有任何输出。",
            ...base,
          };
        }
        if (r.exitCode === null && !r.timedOut) {
          log.push("BUILD", "❌ 进程被异常终止（未返回退出码）", "err");
          return {
            ok: false,
            reason: "进程被系统异常终止，未返回退出码（可能触发了运行时断言或被强制结束）。",
            ...base,
          };
        }
        if (r.timedOut) {
          // GUI 程序（-mwindows）本来就没有控制台输出，窗口消息循环一直运行到超时被杀：
          // 超时 + stderr 空 只是「没崩」，还得靠深度探针抓像素证明「画出来了」。
          if (gui && !r.stderr.trim()) {
            const px = r.pixels;
            if (!px) {
              log.push("BUILD", "✅ GUI 程序窗口已启动并持续运行（深度探针未返回像素，沿用旧判定）", "ok");
              return { ok: true, reason: "GUI 程序已启动（窗口运行中）", ...base };
            }
            if (!px.found) {
              log.push("BUILD", `❌ [PROBE_BLANK] GUI 程序未创建可见窗口（pid=${r.pid}，候选窗口 ${px.candidateWindows}）`, "err");
              return {
                ok: false,
                reason:
                  "[PROBE_BLANK] 程序运行到超时但未创建任何可见窗口，用户看不到任何东西。" +
                  "常见原因：1) CreateWindowExW 返回 NULL 未检查；2) WNDCLASS 未注册或样式错误；" +
                  "3) WinMain 里没进 GetMessage/DispatchMessage 消息循环就退出；" +
                  "4) 只写了逻辑没实际调用窗口 API。请补齐窗口创建 + 消息循环后重新输出完整代码。",
                ...base,
              };
            }
            if (px.pureWhite) {
              log.push(
                "BUILD",
                `❌ [PROBE_BLANK] 窗口一片白：${px.width}×${px.height} avg=(${px.avgR},${px.avgG},${px.avgB}) stddev=${px.stddev.toFixed(1)}`,
                "err",
              );
              return {
                ok: false,
                reason:
                  `[PROBE_BLANK] GUI 窗口一片白（${px.width}×${px.height}，均值 ${Math.round((px.avgR + px.avgG + px.avgB) / 3)}，标准差 ${px.stddev.toFixed(1)}）。` +
                  "窗口建好了但完全没绘制内容。常见原因：1) WM_PAINT 里没 BeginPaint/EndPaint 或没画任何图元；" +
                  "2) 只画在缓存位图上没 BitBlt 到窗口；3) 子控件全部被隐藏。请在 WM_PAINT 里至少绘制背景色 + 一段文字或一个控件。",
                ...base,
              };
            }
            if (px.pureBlack) {
              log.push(
                "BUILD",
                `❌ [PROBE_BLANK] 窗口一片黑：${px.width}×${px.height} avg=(${px.avgR},${px.avgG},${px.avgB}) stddev=${px.stddev.toFixed(1)}`,
                "err",
              );
              return {
                ok: false,
                reason:
                  `[PROBE_BLANK] GUI 窗口一片黑（${px.width}×${px.height}，均值 ${Math.round((px.avgR + px.avgG + px.avgB) / 3)}）。` +
                  "窗口存在但完全没绘制任何前景。请在 WM_PAINT 里画布背景色 + 文字/图形，或添加至少一个可见控件（按钮/编辑框）。",
                ...base,
              };
            }
            if (px.isBlank) {
              log.push(
                "BUILD",
                `❌ [PROBE_BLANK] 窗口内容过于单一：uniqueColors=${px.uniqueColors} stddev=${px.stddev.toFixed(1)}`,
                "err",
              );
              return {
                ok: false,
                reason:
                  `[PROBE_BLANK] GUI 窗口几乎是纯色（颜色种类 ${px.uniqueColors}，亮度标准差 ${px.stddev.toFixed(1)}）。` +
                  "窗口虽然存在，但没有可辨识的内容。请补充：背景色 + 标题文字 + 至少一个交互控件（按钮/编辑框/列表）。",
                ...base,
              };
            }
            log.push(
              "BUILD",
              `✅ GUI 窗口已绘制内容：${px.width}×${px.height} 颜色 ${px.uniqueColors} 种 stddev=${px.stddev.toFixed(1)}`,
              "ok",
            );
            return { ok: true, reason: "GUI 程序已启动并绘制内容", ...base };
          }
          const stdout = r.stdout.trim();
          if (stdout) {
            log.push("BUILD", "✅ 程序已启动并持续运行（等待交互，判定正常）", "ok");
            return { ok: true, reason: "程序已启动，等待交互", ...base };
          }
          const stderr = r.stderr.trim();
          if (stderr) {
            log.push("BUILD", "❌ 程序超时且没有标准输出，仅写入了错误信息", "err");
            return {
              ok: false,
              reason:
                "程序启动后没有正常输出，只写入了错误信息（疑似崩溃或异常终止）。"
                + `\n错误输出：\n${stderr.slice(-400)}`,
              ...base,
            };
          }
          log.push("BUILD", "❌ 程序启动后完全无输出（疑似死循环或卡死）", "err");
          return {
            ok: false,
            reason:
              "程序启动后 3 秒内没有任何输出（疑似死循环或卡死）。"
              + "\n请检查是否存在无限循环，或是否在等待无法触发的输入。交互程序请先输出提示语（如「请输入」）再读取 std::cin。",
            ...base,
          };
        }
        log.push("BUILD", "✅ 程序运行正常退出", "ok");
        return { ok: true, reason: "程序正常退出", ...base };
      } catch (e) {
        const msg = errMsg(e);
        log.push("BUILD", `运行探针未能执行：${msg}（不阻断构建）`, "warn");
        return { ok: true, reason: `运行探针失败：${msg}`, output: "", timedOut: false, exitCode: null };
      } finally {
        this.probing = false;
      }
    },
  },
});
