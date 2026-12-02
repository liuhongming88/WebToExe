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
import { useLayoutStore } from "../../stores/layout";
import { useProjectStore } from "../../stores/project";
import { useThemeStore } from "../../stores/theme";

const project = useProjectStore();
const layout = useLayoutStore();
const theme = useThemeStore();
const host = ref<HTMLDivElement | null>(null);
const status = ref<"idle" | "opening" | "running" | "exited" | "error">("idle");
const errorText = ref("");
const cwd = ref("");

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

async function startSession() {
  if (starting || disposed) return;
  starting = true;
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
  <section class="terminal-panel" aria-label="项目系统终端">
    <header class="terminal-head">
      <span class="terminal-status" :class="status"></span>
      <strong>系统终端</strong>
      <span class="terminal-state">{{ statusText }}</span>
      <span class="terminal-root" :title="cwd || project.root || ''">{{ rootName || "未选择项目" }}</span>
      <span v-if="errorText" class="terminal-error" :title="errorText">{{ errorText }}</span>
      <div class="terminal-actions">
        <button :disabled="starting" title="关闭当前进程并在项目根目录重新打开" @click="startSession">重开</button>
        <button title="清空终端显示" @click="terminal?.clear()">清空</button>
        <button title="关闭终端并结束当前 shell" aria-label="关闭系统终端" @click="layout.showTerminal = false">✕</button>
      </div>
    </header>
    <div ref="host" class="terminal-host"></div>
  </section>
</template>

<style scoped>
.terminal-panel {
  height: 240px;
  flex: 0 0 240px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
  background: #080b12;
  position: relative;
  z-index: 4;
}
.terminal-head {
  height: 32px;
  flex: 0 0 32px;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 8px 0 11px;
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
.terminal-host { flex: 1; min-height: 0; min-width: 0; overflow: hidden; padding: 4px 0 4px 6px; }
.terminal-host :deep(.xterm) { height: 100%; }
:global(:root[data-theme="light"] .terminal-panel) { background: #fff; }
@media (prefers-reduced-motion: reduce) {
  .terminal-panel :deep(.xterm-cursor) { animation: none !important; }
}
</style>
