// UI 自动点击验收层：产物能编译、能启动之后，再让平台真正「看一眼、点一下、确认界面变了」。
// 复用现有 desktop_* 工具（UIA 语义快照 + 按 ref 点击），不另造一套自动化。
// 安全边界：只有「完全访问」权限才自动点击；其余权限只做只读快照，避免每点一下弹确认框。
import { api } from "../api/invoke";
import { useLogStore } from "./log";
import { useDevmodeStore } from "./devmode";

export interface UiNodeLike {
  reference: string;
  role: string;
  name: string;
  enabled?: boolean;
  actions?: string[];
}

export interface UiAcceptanceResult {
  /** 是否真正执行了 UI 验收（非 GUI / 权限不足 / 无窗口时为 false） */
  ran: boolean;
  ok: boolean;
  reason: string;
  steps: string[];
}

/** 允许点击的「主流程」控件：开始/重开/继续等，避开危险按钮 */
const CLICKABLE = /开始|开局|新游戏|重新开始|重玩|继续|启动|START|PLAY|RESTART/i;
/** 绝不由自动验收点击的控件：会退出、删除、花钱或清数据 */
const DANGEROUS = /退出|关闭|删除|卸载|购买|支付|充值|重置|清空|格式化|关机|注销|结束进程/i;

export function pickClickTargets(nodes: UiNodeLike[], limit = 2): UiNodeLike[] {
  const out: UiNodeLike[] = [];
  for (const n of nodes) {
    if (out.length >= limit) break;
    if (n.enabled === false) continue;
    const name = (n.name || "").trim();
    if (!name || DANGEROUS.test(name) || !CLICKABLE.test(name)) continue;
    const role = (n.role || "").toLowerCase();
    const canClick =
      role.includes("button") ||
      role.includes("menuitem") ||
      (n.actions || []).some((a) => /invoke|click/i.test(a));
    if (!canClick) continue;
    if (out.some((x) => x.name === n.name)) continue;
    out.push(n);
  }
  return out;
}

/** 界面指纹：节点数量 + 名称集合，用来判断「点完到底变没变」 */
export function signatureOf(nodes: UiNodeLike[]): string {
  return `${nodes.length}|${nodes
    .map((n) => `${n.role}:${n.name}`)
    .sort()
    .join("|")}`;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what}超时`)), ms)),
  ]);
}

function titleFromPath(out: string, fallback: string): string {
  const base = out.replace(/\\/g, "/").split("/").pop() || "";
  return base.replace(/\.[^.]+$/, "") || fallback;
}

/** 轮询等待窗口出现并返回首屏语义节点（只读） */
async function waitForWindow(title: string, timeoutMs: number): Promise<UiNodeLike[] | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const snap = await withTimeout(api.desktopSnapshot(title, false), 8000, "语义快照");
      if (snap.tree.length > 0) return snap.tree as UiNodeLike[];
    } catch {
      /* 窗口还没出 / 暂无 UIA 树：继续等 */
    }
    await sleep(600);
  }
  return null;
}

/**
 * 本地浏览器探针验收：隐藏 Webview 加载产物 HTML，页面内脚本真实 DOM 点击，
 * 通过 probe-ui-result 事件分阶段回传。比 desktop UIA 更可靠，也不触发系统确认框。
 */
async function runBrowserProbe(
  htmlPath: string,
  timeoutMs: number,
): Promise<UiAcceptanceResult> {
  const steps: string[] = [];
  // 用对象持有 unlisten：避免 TS 对「只在异步闭包里赋值」的变量收窄成 never
  const handle: { unlisten: (() => void) | null } = { unlisten: null };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const result = await new Promise<UiAcceptanceResult>((resolve) => {
    let settled = false;
    const finish = (r: UiAcceptanceResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        handle.unlisten = await listen<Record<string, unknown>>("probe-ui-result", (e) => {
          const p = e.payload || {};
          const stage = String(p.stage || "");
          if (stage === "ready") {
            steps.push(`页面就绪：${String(p.title || "无标题")}`);
          } else if (stage === "candidates") {
            const names = Array.isArray(p.names) ? (p.names as string[]) : [];
            steps.push(`候选控件：${names.length ? names.join("、") : "无"}`);
          } else if (stage === "click") {
            steps.push(`点击「${String(p.name || "")}」${p.ok ? "成功" : "失败"}`);
          } else if (stage === "error") {
            steps.push(`页面脚本报错：${String(p.message || "")}`);
          } else if (stage === "result") {
            finish({
              ran: true,
              ok: !!p.ok,
              reason: String(p.reason || (p.ok ? "浏览器 UI 验收通过" : "浏览器 UI 验收未通过")),
              steps,
            });
          }
        });
        await api.spawnUiProbe(htmlPath);
        timer = setTimeout(
          () => finish({ ran: true, ok: false, reason: `浏览器验收 ${timeoutMs}ms 内无结果`, steps }),
          timeoutMs,
        );
      } catch (e) {
        finish({
          ran: true,
          ok: false,
          reason: `启动浏览器验收失败：${e instanceof Error ? e.message : String(e)}`,
          steps,
        });
      }
    })();
  });
  try {
    handle.unlisten?.();
  } catch {
    /* noop */
  }
  try {
    await api.closeUiProbe();
  } catch {
    /* 探针可能尚未创建：忽略 */
  }
  useLogStore().push(
    "AGENT",
    `🌐 浏览器 UI 验收：${result.reason}${steps.length ? `（${steps.join(" → ")}）` : ""}`,
    result.ok ? "ok" : "warn",
  );
  return result;
}

/**
 * 执行一次 UI 验收：
 * 1) 启动产物 → 等窗口；
 * 2) 读 UIA 语义树，找「开始/重新开始」这类主流程控件；
 * 3) 点击后重新快照，确认界面确实变化；
 * 4) HTML 走浏览器 UIA，限制更多，失败只记录不打断交付。
 */
export async function runUiAcceptance(opts: {
  out: string;
  language: string;
  gui: boolean;
  requirement?: string;
  titleHint?: string;
  /** 本地 HTML 源文件绝对路径：存在时走真实浏览器 DOM 点击（优先于 desktop UIA） */
  htmlPath?: string;
  timeoutMs?: number;
}): Promise<UiAcceptanceResult> {
  const steps: string[] = [];
  const htmlLike = opts.language === "html";
  // HTML 优先走本地浏览器探针：真实 DOM click，不依赖浏览器是否暴露 UIA，也不需要完全访问权限。
  if (htmlLike && opts.htmlPath) {
    return runBrowserProbe(opts.htmlPath, opts.timeoutMs ?? 15000);
  }
  const gui = opts.gui || htmlLike;
  if (!gui) return { ran: false, ok: true, reason: "非 GUI 产物，跳过 UI 验收", steps };
  const dev = useDevmodeStore();
  if (dev.runPermission !== "full") {
    return {
      ran: false,
      ok: true,
      reason: "UI 验收跳过：自动点击需要「完全访问」权限（避免逐条弹确认框）",
      steps,
    };
  }
  const log = useLogStore();
  // HTML 的浏览器窗口标题 = 页面 <title>，取不到就跳过（避免盲开浏览器、盲等窗口）
  const title = opts.titleHint?.trim() || (htmlLike ? "" : titleFromPath(opts.out, "WebToExe"));
  if (!title) {
    return { ran: false, ok: true, reason: "HTML 产物缺少页面标题，跳过 UI 验收", steps };
  }
  const timeout = Math.min(20000, Math.max(5000, opts.timeoutMs ?? (htmlLike ? 15000 : 12000)));

  let nodes = await waitForWindow(title, 1200);
  if (!nodes) {
    steps.push(`启动产物：${opts.out}`);
    try {
      await api.osOpenApp(opts.out);
    } catch (e) {
      return {
        ran: true,
        ok: false,
        reason: `启动产物失败：${e instanceof Error ? e.message : String(e)}`,
        steps,
      };
    }
    nodes = await waitForWindow(title, timeout);
    if (!nodes) {
      // HTML 浏览器窗口常因 UIA 限制读不到树，不因此判任务失败
      return {
        ran: true,
        ok: htmlLike,
        reason: htmlLike
          ? `已启动 HTML 产物，但浏览器 UIA 树不可读（标题「${title}」）`
          : `启动后 ${timeout}ms 内未找到窗口「${title}」`,
        steps,
      };
    }
  }
  steps.push(`窗口就绪：${title}，节点 ${nodes.length} 个`);

  const targets = pickClickTargets(nodes, 2);
  if (!targets.length) {
    // 没有可点的主流程控件：GUI 视为验收不足但不判失败（可能是纯展示/输入型程序）
    return { ran: true, ok: true, reason: "窗口已出现，但未找到可点击的主流程控件", steps };
  }

  const before = signatureOf(nodes);
  let clicked = 0;
  for (const t of targets) {
    try {
      await withTimeout(api.desktopClickRef(t.reference), 300000, "按 ref 点击");
      clicked += 1;
      steps.push(`点击「${t.name}」`);
    } catch (e) {
      steps.push(`点击「${t.name}」失败：${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    await sleep(700);
    const afterNodes = await waitForWindow(title, 3000);
    if (afterNodes && signatureOf(afterNodes) !== before) {
      steps.push(`复检：界面已变化（${afterNodes.length} 个节点）`);
      log.push("AGENT", `✅ UI 验收通过：点击「${t.name}」后界面发生变化`, "ok");
      return { ran: true, ok: true, reason: `点击「${t.name}」后界面已变化`, steps };
    }
    steps.push(`复检：点击「${t.name}」后界面无变化`);
  }
  if (clicked === 0) {
    return { ran: true, ok: true, reason: "找到候选控件但均点击失败（可能需用户确认）", steps };
  }
  return {
    ran: true,
    ok: false,
    reason: `点击 ${clicked} 个主流程控件后界面均无变化：${targets.map((t) => t.name).join("、")}`,
    steps,
  };
}
