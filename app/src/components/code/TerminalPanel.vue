<script setup lang="ts">
// P0 内嵌系统终端：xterm.js 负责显示与按键，Rust PTY 负责真实 shell。
// 与 DevTerminal（AI 对话面板）完全分离；工作目录始终是当前项目根。
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type IDisposable } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api, errMsg } from "../../api/invoke";
import type { TerminalExitPayload, TerminalOutputPayload } from "../../api/modules/terminal";
import { useLayoutStore, TERMINAL_MIN_H, TERMINAL_MAX_H } from "../../stores/layout";
import { useProjectStore } from "../../stores/project";
import { useThemeStore } from "../../stores/theme";

const project = useProjectStore();
const layout = useLayoutStore();
const theme = useThemeStore();
const host = ref<HTMLDivElement | null>(null);
const panelEl = ref<HTMLElement | null>(null);
const status = ref<"idle" | "opening" | "running" | "exited" | "error">("idle");
const errorText = ref("");
const cwd = ref("");

/** 常用命令：用户记不住命令，点一下直接写入 shell 标准输入并回车执行。 */
const commandsOpen = ref(false);
const COMMON_CMDS: Array<{ label: string; cmd: string; hint: string }> = [
  { label: "dir", cmd: "dir", hint: "列出当前目录文件" },
  { label: "cls", cmd: "cls", hint: "清空终端显示" },
  { label: "node -v", cmd: "node -v", hint: "Node 版本" },
  { label: "npm -v", cmd: "npm -v", hint: "npm 版本" },
  { label: "git status", cmd: "git status", hint: "仓库改动状态" },
  { label: "git log --oneline -5", cmd: "git log --oneline -5", hint: "最近 5 条提交" },
  { label: "cargo --version", cmd: "cargo --version", hint: "Rust 版本" },
  { label: "where node", cmd: "where node", hint: "Node 安装路径" },
];
function runCommand(cmd: string) {
  commandsOpen.value = false;
  if (sessionId && status.value === "running") {
    void api.terminalWrite(sessionId, cmd + "\r").catch((e) => {
      errorText.value = errMsg(e);
    });
  } else {
    terminal?.writeln("\r\n[终端未运行，请先点「重开」启动]");
  }
  terminal?.focus();
}

/**
 * 终端高度：可拖拽（上边缘拖动条）+ 记住用户拖动结果（layout.terminalHeight 持久化）。
 * 旧版把 240px 写死在样式里，1080p 屏上只剩十来行，读一次编译日志要滚半天。
 */
const dragging = ref(false);
const maximized = ref(false);
let dragStartY = 0;
let dragStartH = 0;
let restoreHeight: number | null = null;

/** 当前中栏能给终端的上限：留 160px 给上方对话/网页，避免终端把整栏吃掉 */
function maxAllowed(): number {
  const parentH = panelEl.value?.parentElement?.clientHeight ?? 900;
  return Math.max(TERMINAL_MIN_H, Math.min(TERMINAL_MAX_H, parentH - 160));
}

function startResize(e: PointerEvent) {
  dragging.value = true;
  maximized.value = false;
  restoreHeight = null;
  dragStartY = e.clientY;
  dragStartH = layout.terminalHeight;
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
}

function moveResize(e: PointerEvent) {
  if (!dragging.value) return;
  const next = dragStartH - (e.clientY - dragStartY);
  layout.setTerminalHeight(Math.min(maxAllowed(), Math.max(TERMINAL_MIN_H, next)));
}

function endResize(e: PointerEvent) {
  if (!dragging.value) return;
  dragging.value = false;
  (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
}

/** 铺满中栏 / 还原：一键把终端拉到可用高度，再点回到原来的高度 */
function toggleMaximize() {
  if (!maximized.value) {
    restoreHeight = layout.terminalHeight;
    layout.setTerminalHeight(maxAllowed());
    maximized.value = true;
  } else {
    layout.setTerminalHeight(restoreHeight ?? layout.terminalHeight);
    restoreHeight = null;
    maximized.value = false;
  }
}

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let inputBinding: IDisposable | null = null;
let resizeObserver: ResizeObserver | null = null;
let resizeFrame = 0;
let sessionId = "";
let starting = false;
let disposed = false;
let unlisteners: UnlistenFn[] = [];
// open 命令返回前 PTY 可能已有输出；先缓存，拿到 sessionId 后按 id 补写。
let earlyOutput: TerminalOutputPayload[] = [];
let earlyExit: TerminalExitPayload[] = [];
// 秒退自愈：shell 起来后几秒内非 0 退出（子进程被拦 / conhost 回收 / 杀软干扰）时自动重开，
// 而不是把一个「已退出 · 退出码 N」的死终端丢在用户面前。最多连着重开 2 次。
let startedAt = 0;
let autoRetry = 0;
let retryTimer = 0;

const statusText = computed(() => ({
  idle: project.root ? "待连接" : "等待项目",
  opening: "启动中",
  running: "已连接",
  exited: "已退出",
  error: "启动失败",
}[status.value]));
const rootName = computed(() => {
  const root = (cwd.value || project.root || "").replace(/[\\/]+$/, "");
  return root.split(/[\\/]/).pop() || root;
});

function xtermTheme(dark: boolean) {
  return dark
    ? { background: "#080b12", foreground: "#d5deeb", cursor: "#22d3ee", selectionBackground: "#264f78" }
    : { background: "#ffffff", foreground: "#1f2937", cursor: "#0891b2", selectionBackground: "#bfe8ff" };
}

function writeOutput(payload: TerminalOutputPayload) {
  if (!sessionId) {
    earlyOutput.push(payload);
    return;
  }
  if (payload.sessionId === sessionId) terminal?.write(payload.data);
}

function onProcessExit(payload: TerminalExitPayload) {
  if (!sessionId) {
    earlyExit.push(payload);
    return;
  }
  if (payload.sessionId !== sessionId) return;
  status.value = "exited";
  const code = payload.code === null ? "未知退出码" : `退出码 ${payload.code}`;
  const lifetime = startedAt ? Date.now() - startedAt : Number.MAX_SAFE_INTEGER;
  // 秒退自愈：启动 5 秒内非 0 退出，多半是子进程被拦 / conhost 被回收，自动重开一次比让用户自己点强
  if (lifetime < 5000 && payload.code !== 0 && autoRetry < 2 && !disposed) {
    autoRetry += 1;
    terminal?.writeln(`\r\n[shell 启动即退出 · ${code}；自动重开第 ${autoRetry} 次…]`);
    window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => {
      if (!disposed) void startSession(true);
    }, 500);
    return;
  }
  // 稳定运行过再退出：清零自愈计数，下次启动照样有重试机会
  autoRetry = 0;
  terminal?.writeln(`\r\n[进程已结束 · ${code}；点「重开」启动新会话]`);
}

async function bindEvents() {
  const offs = await Promise.all([
    listen<TerminalOutputPayload>("terminal://output", (e) => writeOutput(e.payload)),
    listen<TerminalExitPayload>("terminal://exit", (e) => onProcessExit(e.payload)),
  ]);
  if (disposed) {
    for (const off of offs) off();
    return;
  }
  unlisteners = offs;
}

function fit(notify = true) {
  if (!terminal || !fitAddon || !host.value) return;
  try {
    fitAddon.fit();
    if (notify && sessionId && status.value === "running") {
      void api.terminalResize(sessionId, terminal.cols, terminal.rows).catch(() => {
        // 进程刚好退出时 resize 会失败；退出事件已经负责更新界面。
      });
    }
  } catch {
    // 面板隐藏或宿主尺寸为 0 时跳过本轮测量。
  }
}

function scheduleFit() {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => fit());
}

async function startSession(retry = false) {
  if (starting || disposed) return;
  starting = true;
  // 用户手动「重开」重置自愈计数；自动重开则沿用当前计数
  if (!retry) {
    autoRetry = 0;
    window.clearTimeout(retryTimer);
  }
  const oldId = sessionId;
  sessionId = "";
  earlyOutput = [];
  earlyExit = [];
  if (oldId) {
    try { await api.terminalClose(oldId); } catch { /* 已退出则无需重复清理 */ }
  }
  terminal?.reset();
  errorText.value = "";
  cwd.value = "";
  const root = project.root;
  if (!root) {
    status.value = "idle";
    starting = false;
    terminal?.writeln("请先选择项目目录，再打开系统终端。");
    return;
  }
  status.value = "opening";
  try {
    fit(false);
    const opened = await api.terminalOpen(root, terminal?.cols ?? 80, terminal?.rows ?? 24);
    if (disposed) {
      await api.terminalClose(opened.sessionId).catch(() => false);
      return;
    }
    sessionId = opened.sessionId;
    cwd.value = opened.cwd;
    status.value = "running";
    startedAt = Date.now();
    for (const p of earlyOutput.filter((p) => p.sessionId === sessionId)) terminal?.write(p.data);
    const exited = earlyExit.find((p) => p.sessionId === sessionId);
    earlyOutput = [];
    earlyExit = [];
    if (exited) onProcessExit(exited);
    fit();
    terminal?.focus();
  } catch (e) {
    status.value = "error";
    errorText.value = errMsg(e);
    terminal?.writeln(`\r\n终端启动失败：${errorText.value}`);
  } finally {
    starting = false;
  }
}

onMounted(async () => {
  if (!host.value) return;
  terminal = new Terminal({
    fontSize: 12,
    lineHeight: 1.25,
    fontFamily: "Cascadia Mono, Consolas, monospace",
    cursorBlink: true,
    rightClickSelectsWord: true,
    scrollback: 5000,
    theme: xtermTheme(theme.isDark),
  });
  fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(host.value);
  fit(false);
  inputBinding = terminal.onData((data) => {
    if (sessionId && status.value === "running") {
      void api.terminalWrite(sessionId, data).catch((e) => {
        errorText.value = errMsg(e);
      });
    }
  });
  resizeObserver = new ResizeObserver(scheduleFit);
  resizeObserver.observe(host.value);
  await bindEvents();
  await startSession();
});

watch(() => project.root, (next, prev) => {
  if (next !== prev) void startSession();
});
watch(() => theme.isDark, (dark) => {
  if (terminal) terminal.options.theme = xtermTheme(dark);
});

onBeforeUnmount(() => {
  disposed = true;
  window.clearTimeout(retryTimer);
  cancelAnimationFrame(resizeFrame);
  resizeObserver?.disconnect();
  resizeObserver = null;
  for (const off of unlisteners) {
    try { off(); } catch { /* 热重载时监听器可能已由宿主销毁 */ }
  }
  unlisteners = [];
  inputBinding?.dispose();
  inputBinding = null;
  if (sessionId) void api.terminalClose(sessionId).catch(() => false);
  sessionId = "";
  terminal?.dispose();
  terminal = null;
});
</script>

<template>
  <section
    ref="panelEl"
    class="terminal-panel"
    :class="{ resizing: dragging, maximized }"
    :style="{ height: `${layout.terminalHeight}px` }"
    aria-label="项目系统终端"
  >
    <!-- 上边缘拖动条：按住上下拖动改终端高度，双击恢复默认（窗口高 42%） -->
    <div
      class="terminal-resize"
      title="按住上下拖动调整终端高度（双击恢复默认）"
      @pointerdown="startResize"
      @pointermove="moveResize"
      @pointerup="endResize"
      @pointercancel="endResize"
      @dblclick="layout.resetTerminalHeight()"
    >
      <span class="terminal-grip"></span>
    </div>
    <header class="terminal-head">
      <span class="terminal-status" :class="status"></span>
      <strong>系统终端</strong>
      <span class="terminal-state">{{ statusText }}</span>
      <span class="terminal-root" :title="cwd || project.root || ''">{{ rootName || "未选择项目" }}</span>
      <span v-if="errorText" class="terminal-error" :title="errorText">{{ errorText }}</span>
      <div class="terminal-actions">
        <div class="cmd-anchor">
          <button
            :class="{ on: commandsOpen }"
            title="常用命令：记不住就点这里，一下执行"
            aria-label="常用命令"
            @click.stop="commandsOpen = !commandsOpen"
          >⚡ 命令</button>
          <div v-if="commandsOpen" class="cmd-pop" @click.stop>
            <div class="cmd-head">常用命令（点一下执行）</div>
            <button
              v-for="c in COMMON_CMDS"
              :key="c.cmd"
              class="cmd-item"
              :title="c.hint"
              @click.stop="runCommand(c.cmd)"
            >
              <span class="cmd-label">{{ c.label }}</span>
              <span class="cmd-hint">{{ c.hint }}</span>
            </button>
          </div>
        </div>
        <button
          :title="maximized ? '还原终端高度' : '终端铺满中栏'"
          :aria-label="maximized ? '还原终端高度' : '终端铺满中栏'"
          @click="toggleMaximize"
        >
          {{ maximized ? "⤡" : "⤢" }}
        </button>
        <button :disabled="starting" title="关闭当前进程并在项目根目录重新打开" @click="startSession()">重开</button>
        <button title="清空终端显示" @click="terminal?.clear()">清空</button>
        <button title="关闭终端并结束当前 shell" aria-label="关闭系统终端" @click="layout.showTerminal = false">✕</button>
      </div>
    </header>
    <div ref="host" class="terminal-host"></div>
  </section>
</template>

<style scoped>
.terminal-panel {
  /* 高度由 layout.terminalHeight 内联控制（上边缘拖动条可上下拉伸、双击复位、⤢ 铺满） */
  flex: 0 0 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
  background: #080b12;
  position: relative;
  z-index: 4;
  transition: height 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.terminal-panel.resizing { transition: none; }
/* 上边缘拖动条：与主脑面板同一套「刻度尺」语言，悬停/拖动时变强调色 */
.terminal-resize {
  position: absolute; top: 0; left: 0; right: 0; height: 9px;
  z-index: 5; cursor: row-resize; touch-action: none;
  display: flex; align-items: center; justify-content: center;
}
.terminal-grip {
  width: 64px; height: 5px; border-radius: 0;
  background: repeating-linear-gradient(90deg, var(--line-strong) 0 1px, transparent 1px 6px);
  transition: width 0.12s ease;
}
.terminal-resize:hover .terminal-grip,
.terminal-panel.resizing .terminal-grip {
  width: 96px;
  background: repeating-linear-gradient(90deg, var(--accent) 0 1px, transparent 1px 6px);
}
.terminal-panel.resizing { border-color: var(--accent); }
.terminal-head {
  /* 顶部 9px 让给拖动条命中区，标题行本身仍占满 32px */
  height: 41px;
  flex: 0 0 41px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 9px 8px 0 11px;
  color: var(--t2);
  background: var(--surface-1);
  border-bottom: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 11px;
}
.terminal-head strong { color: var(--t1); font-size: 12px; }
.terminal-status { width: 6px; height: 6px; border-radius: 50%; background: var(--t3); flex: 0 0 auto; }
.terminal-status.running { background: #34d399; }
.terminal-status.opening { background: var(--accent); }
.terminal-status.error, .terminal-status.exited { background: var(--c-alert); }
.terminal-root { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px; }
.terminal-error { color: var(--c-alert); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.terminal-actions { margin-left: auto; display: flex; gap: 3px; flex: 0 0 auto; }
.terminal-actions button {
  border: 0;
  border-radius: var(--r-sm);
  padding: 3px 7px;
  background: transparent;
  color: var(--t2);
  font: inherit;
  cursor: pointer;
}
.terminal-actions button:hover { color: var(--t1); background: var(--ink-1); }
.terminal-actions button:disabled { opacity: 0.45; cursor: default; }
/* 常用命令下拉：锚在「⚡ 命令」按钮上，向上展开成命令清单 */
.cmd-anchor { position: relative; }
.cmd-anchor button.on { color: var(--t1); background: var(--ink-1); }
.cmd-pop {
  position: absolute; left: 0; bottom: calc(100% + 6px);
  min-width: 220px; max-width: 300px;
  display: flex; flex-direction: column; gap: 1px;
  padding: 4px;
  background: var(--surface-2);
  border: 1px solid var(--line-strong); border-radius: var(--r-lg);
  box-shadow: var(--shadow-panel);
  z-index: 10;
}
.cmd-head {
  padding: 4px 8px 5px;
  font-size: 10px; letter-spacing: 0.04em; color: var(--t3);
}
.cmd-item {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 8px; border: 0; border-radius: var(--r-sm);
  background: transparent; color: var(--t1);
  font-family: var(--font-mono); font-size: 11.5px; text-align: left;
  cursor: pointer;
}
.cmd-item:hover { background: var(--ink-1); }
.cmd-label { font-weight: 600; white-space: nowrap; }
.cmd-hint {
  margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10px; color: var(--t3);
}
.terminal-host { flex: 1; min-height: 0; min-width: 0; overflow: hidden; padding: 4px 0 4px 6px; }
.terminal-host :deep(.xterm) { height: 100%; }
:global(:root[data-theme="light"] .terminal-panel) { background: #fff; }
@media (prefers-reduced-motion: reduce) {
  .terminal-panel :deep(.xterm-cursor) { animation: none !important; }
}
</style>
