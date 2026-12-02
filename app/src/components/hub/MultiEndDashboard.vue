<!-- V9.2 多端总控指挥中心（全屏数据大屏）
     平台=总控：一屏实时监控本机全部 AI 编译端（进程/PID/在线/忙闲），
     中心环形拓扑 + 动态数据流；右侧任务指令台可直接给主脑下发或拆给多端；
     底部子任务流水线 + 实时事件流。无需逐端去点。 -->
<template>
  <Teleport to="body">
    <Transition name="cmd">
      <div v-if="visible" class="cmd-mask" @keydown.esc="emit('close')">
        <div class="cmd-bg" aria-hidden="true">
          <div class="cmd-grid"></div>
          <div class="cmd-scan"></div>
          <div class="cmd-orb orb-a"></div>
          <div class="cmd-orb orb-b"></div>
          <div class="cmd-orb orb-c"></div>
          <div class="cmd-stars"></div>
        </div>

        <div class="cmd-stage">
          <!-- 顶栏 -->
          <header class="cmd-head">
            <div class="head-left">
              <span class="head-bolt">◈</span>
              <div>
                <div class="head-title">MULTI-END COMMAND CENTER</div>
                <div class="head-sub">多端总控指挥中心 · 实时进程监控 · 任务指令下发</div>
              </div>
            </div>
            <div class="head-right">
              <span class="live"><i></i>LIVE {{ clock }}</span>
              <span class="tick">TICK {{ st.tick }}</span>
              <span class="badge" :class="{ on: st.monitoring }">{{ st.monitoring ? "监控中" : "已暂停" }}</span>
              <button class="close" title="关闭大屏" @click="emit('close')">✕</button>
            </div>
          </header>

          <div class="cmd-grid-main">
            <!-- 左：指标 -->
            <aside class="col-left">
              <div class="panel">
                <div class="panel-title">◉ 端态势总览</div>
                <div class="hero-row">
                  <div class="hero" style="--ac: var(--accent)">
                    <div class="hero-k">全部端</div>
                    <div class="hero-v">{{ stats.total }}</div>
                    <div class="hero-d">已装 {{ stats.found }}</div>
                  </div>
                  <div class="hero" style="--ac: var(--c-ok)">
                    <div class="hero-k">在线</div>
                    <div class="hero-v">{{ stats.online }}</div>
                    <div class="hero-d">离线 {{ stats.offline }}</div>
                  </div>
                  <div class="hero" style="--ac: var(--c-gold)">
                    <div class="hero-k">执行中</div>
                    <div class="hero-v">{{ stats.busy }}</div>
                    <div class="hero-d">待办 {{ stats.pending }}</div>
                  </div>
                </div>
              </div>

              <div class="panel">
                <div class="panel-title">◈ 任务水位</div>
                <div class="rings">
                  <div class="ring" style="--rc: var(--accent)">
                    <svg viewBox="0 0 100 100" class="ring-svg">
                      <circle cx="50" cy="50" r="42" class="track" />
                      <circle cx="50" cy="50" r="42" class="val" :stroke-dasharray="`${pct(stats.online, stats.total)} 264`" />
                    </svg>
                    <div class="ring-txt"><b>{{ pct(stats.online, stats.total) }}%</b><span>在线率</span></div>
                  </div>
                  <div class="ring" style="--rc: var(--c-ok)">
                    <svg viewBox="0 0 100 100" class="ring-svg">
                      <circle cx="50" cy="50" r="42" class="track" />
                      <circle cx="50" cy="50" r="42" class="val" :stroke-dasharray="`${pct(stats.done, Math.max(1, stats.done + stats.failed + stats.pending))} 264`" />
                    </svg>
                    <div class="ring-txt"><b>{{ stats.done }}</b><span>已完成</span></div>
                  </div>
                  <div class="ring" style="--rc: var(--accent)">
                    <svg viewBox="0 0 100 100" class="ring-svg">
                      <circle cx="50" cy="50" r="42" class="track" />
                      <circle cx="50" cy="50" r="42" class="val" :stroke-dasharray="`${pct(stats.busy, stats.total)} 264`" />
                    </svg>
                    <div class="ring-txt"><b>{{ stats.busy }}</b><span>并行中</span></div>
                  </div>
                </div>
                <div class="legend">
                  <span><i class="dot ok"></i>空闲</span>
                  <span><i class="dot busy"></i>忙碌</span>
                  <span><i class="dot off"></i>离线</span>
                </div>
              </div>

              <div class="panel">
                <div class="panel-title">◇ 协作控制</div>
                <div class="ctrl-grid">
                  <button class="ctrl primary" :disabled="!stats.online" @click="collabStart">协作开始 · 最小化其他端</button>
                  <button class="ctrl" :disabled="!st.subtasks.length" @click="st.mergeOutputs()">合并产物 · 统一编译</button>
                  <button class="ctrl ghost" @click="st.discover(false)">重新扫描（含 CLI 探活）</button>
                  <button class="ctrl ghost" :class="{ on: st.monitoring }" @click="toggleMonitor">
                    {{ st.monitoring ? "暂停实时监控" : "开启实时监控" }}
                  </button>
                </div>
                <div class="root" :class="{ warn: !proj.root }">
                  {{ proj.root ? `项目根 ${proj.root}` : "未选项目根：注入 / 合并前请先选项目" }}
                </div>
                <pre v-if="st.mergeSummary" class="merge">{{ st.mergeSummary }}</pre>
              </div>
            </aside>

            <!-- 中：环形拓扑 -->
            <main class="col-center">
              <div class="topo">
                <svg class="topo-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <defs>
                    <linearGradient id="flow" x1="0" y1="0" x2="1" y2="1">
                      <stop offset="0%" style="stop-color: var(--accent); stop-opacity: 0.9" />
                      <stop offset="100%" style="stop-color: var(--accent); stop-opacity: 0.25" />
                    </linearGradient>
                  </defs>
                  <line
                    v-for="n in nodes"
                    :key="`l-${n.id}`"
                    x1="50"
                    y1="50"
                    :x2="n.x"
                    :y2="n.y"
                    class="link"
                    :class="{ live: n.online, busy: n.busy }"
                    stroke="url(#flow)"
                  />
                  <circle
                    v-for="n in nodes.filter((x) => x.online)"
                    :key="`p-${n.id}`"
                    :r="0.7"
                    class="packet"
                  >
                    <animateMotion :path="n.path" dur="2.4s" repeatCount="indefinite" />
                  </circle>
                </svg>

                <div class="core" :class="{ busy: stats.busy > 0 }">
                  <div class="core-ring"></div>
                  <div class="core-ring r2"></div>
                  <div class="core-inner">
                    <div class="core-name">WEBTOEXE</div>
                    <div class="core-sub">总控核心</div>
                    <div class="core-num">{{ stats.online }}<span>/{{ stats.total }}</span></div>
                  </div>
                </div>

                <button
                  v-for="n in nodes"
                  :key="n.id"
                  class="node"
                  :class="[n.status, { sel: selected === n.id }]"
                  :style="{ left: `${n.x}%`, top: `${n.y}%` }"
                  :title="`${n.name} · ${statusLabel(n.status)}${n.pid ? ` · pid ${n.pid}` : ''}`"
                  @click="selected = selected === n.id ? null : n.id"
                >
                  <span class="node-dot"></span>
                  <span class="node-name">{{ n.name }}</span>
                  <span class="node-meta">{{ n.kindLabel }} · {{ statusLabel(n.status) }}</span>
                  <span v-if="n.pid" class="node-pid">PID {{ n.pid }}</span>
                </button>
              </div>

              <div v-if="active" class="detail">
                <div class="detail-head">
                  <span class="detail-name">{{ active.name }}</span>
                  <span class="detail-kind">{{ active.kindLabel }}</span>
                  <span class="detail-status" :class="active.status">{{ statusLabel(active.status) }}</span>
                  <button class="detail-close" @click="selected = null">收起</button>
                </div>
                <div class="detail-row">
                  <span>侧重</span>
                  <em v-for="s in active.specialty" :key="s">{{ s }}</em>
                  <em v-if="active.providerRef" class="gw">网关 {{ active.providerRef }}</em>
                </div>
                <div class="detail-row path">{{ active.exePath || "未检测到可执行路径（CLI 在 PATH）" }}</div>
                <div class="detail-actions">
                  <button class="mini" @click="st.launchEnd(active.id)">启动</button>
                  <button class="mini" :disabled="!active.pid" @click="st.focusEnd(active.id)">聚焦</button>
                  <button class="mini" :disabled="!stats.online" @click="st.minimizeOthers(active.id)">最小化其他</button>
                </div>
                <div v-if="st.runtime[active.id]?.lastOutput" class="detail-out">{{ st.runtime[active.id]?.lastOutput }}</div>
              </div>

              <div class="panel pipeline">
                <div class="panel-title">▷ 子任务流水线</div>
                <div v-if="!st.subtasks.length" class="empty">暂无子任务。在右侧指令台输入任务并「拆给多端」。</div>
                <div v-else class="tasks">
                  <div v-for="t in st.subtasks.slice(-8)" :key="t.id" class="task" :class="t.status">
                    <span class="task-dot"></span>
                    <span class="task-title" :title="t.title">{{ t.title }}</span>
                    <span class="task-end">{{ endName(t.endId) }}</span>
                    <span class="task-bar"><i :style="{ width: `${taskProgress(t.status)}%` }"></i></span>
                    <span class="task-state">{{ taskLabel(t.status) }}</span>
                  </div>
                </div>
              </div>
            </main>

            <!-- 右：指令台 + 事件流 -->
            <aside class="col-right">
              <div class="panel console">
                <div class="panel-title">⌘ 任务指令台</div>
                <textarea
                  v-model="taskText"
                  rows="4"
                  spellcheck="false"
                  placeholder="输入总任务或逐行子任务，例如：\n编译 C++ 后端模块\n生成前端数据大屏\n写产品发布文案"
                  @keydown.ctrl.enter.prevent="send"
                />
                <div class="console-row">
                  <label class="seg" :class="{ on: mode === 'ends' }">
                    <input v-model="mode" type="radio" value="ends" /> 拆给多端
                  </label>
                  <label class="seg" :class="{ on: mode === 'brain' }">
                    <input v-model="mode" type="radio" value="brain" /> 总控主脑
                  </label>
                  <button class="send" :disabled="!taskText.trim() || sending" @click="send">
                    {{ sending ? "下发中…" : "下发任务" }}
                  </button>
                </div>
                <div class="hint">Ctrl+Enter 下发 · 拆给多端会按侧重自动派活，Agent 端立即执行</div>
              </div>

              <div class="panel stream">
                <div class="panel-title">≋ 实时数据流</div>
                <div v-if="!st.events.length" class="empty">等待事件…</div>
                <div v-else class="stream-list">
                  <div v-for="(e, i) in recentEvents" :key="i" class="stream-line" :class="e.level">
                    <span class="stream-ts">{{ hhmmss(e.ts) }}</span>
                    <span class="stream-msg">{{ e.msg }}</span>
                  </div>
                </div>
              </div>

              <div class="panel health">
                <div class="panel-title">◇ 通道健康</div>
                <div class="health-row">
                  <span>实时监控</span>
                  <b :class="st.monitoring ? 'ok' : 'warn'">{{ st.monitoring ? "运行" : "暂停" }}</b>
                </div>
                <div class="health-row">
                  <span>最近扫描</span>
                  <b>{{ st.detectedAt ? hhmmss(st.detectedAt) : "—" }}</b>
                </div>
                <div class="health-row">
                  <span>进程快照</span>
                  <b class="ok">{{ stats.online }} 端在线</b>
                </div>
                <div class="health-row">
                  <span>任务队列</span>
                  <b :class="stats.failed ? 'warn' : 'ok'">待办 {{ stats.pending }} / 失败 {{ stats.failed }}</b>
                </div>
              </div>
            </aside>
          </div>

          <footer class="cmd-foot">
            <span>平台=总控 · 各端独立 _multi/&lt;endId&gt;/&lt;taskId&gt;/ · 合并后统一编译</span>
            <span class="foot-live"><i></i> 数据每 {{ Math.round(monitorMs / 1000) }}s 刷新</span>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useMultiEndStore, type EndRuntimeStatus } from "../../stores/multiEnd";
import { useProjectStore } from "../../stores/project";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useToastStore } from "../../stores/toast";

const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ (e: "close"): void }>();

const st = useMultiEndStore();
const proj = useProjectStore();
const orc = useOrchestratorStore();
const toast = useToastStore();

const monitorMs = 4000;
const now = ref(Date.now());
const taskText = ref("");
const mode = ref<"ends" | "brain">("ends");
const sending = ref(false);
const selected = ref<string | null>(null);
let clockTimer: ReturnType<typeof setInterval> | null = null;

const clock = computed(() => {
  const d = new Date(now.value);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
});
const stats = computed(() => st.stats);

const recentEvents = computed(() => st.events.slice(-50).reverse());

const nodes = computed(() => {
  const list = st.ends;
  const n = Math.max(1, list.length);
  return list.map((e, i) => {
    const angle = -Math.PI / 2 + (i / n) * Math.PI * 2;
    const status = statusOf(e.id);
    const x = 50 + 35 * Math.cos(angle);
    const y = 50 + 35 * Math.sin(angle);
    return {
      id: e.id,
      name: e.name,
      kindLabel: kindLabel(e.kind),
      specialty: e.specialty,
      providerRef: e.providerRef,
      exePath: e.exePath,
      pid: e.pid ?? st.runtime[e.id]?.pid ?? null,
      status,
      online: status === "idle" || status === "busy" || status === "queue",
      busy: status === "busy",
      path: `M50,50 L${x.toFixed(2)},${y.toFixed(2)}`,
      x,
      y,
    };
  });
});
const active = computed(() => nodes.value.find((n) => n.id === selected.value) ?? null);

watch(
  () => props.visible,
  (v) => {
    if (v) {
      st.startMonitor(monitorMs);
      now.value = Date.now();
      clockTimer = setInterval(() => (now.value = Date.now()), 1000);
    } else {
      st.stopMonitor();
      if (clockTimer !== null) {
        clearInterval(clockTimer);
        clockTimer = null;
      }
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  st.stopMonitor();
  if (clockTimer !== null) clearInterval(clockTimer);
});

function pad(n: number) {
  return String(n).padStart(2, "0");
}
function hhmmss(ts: number) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function pct(a: number, b: number) {
  if (!b) return 0;
  return Math.round((a / b) * 100);
}
function kindLabel(k: string) {
  return k === "model" ? "模型端" : k === "agent" ? "Agent端" : "IDE端";
}
function statusOf(id: string): EndRuntimeStatus {
  const r = st.runtime[id];
  if (r?.status === "busy") return "busy";
  if (r?.status === "queue") return "queue";
  const e = st.ends.find((x) => x.id === id);
  if (r?.pid || e?.processAlive || e?.pid) return "idle";
  return "offline";
}
function statusLabel(s: EndRuntimeStatus) {
  return s === "busy" ? "忙碌" : s === "queue" ? "排队" : s === "idle" ? "空闲" : "离线";
}
function taskLabel(s: string) {
  return s === "running" ? "执行中" : s === "done" ? "完成" : s === "failed" ? "失败" : "待派";
}
function taskProgress(s: string) {
  return s === "running" ? 62 : s === "done" ? 100 : s === "failed" ? 100 : 12;
}
function endName(id: string | null) {
  if (!id) return "未派端";
  return st.ends.find((e) => e.id === id)?.name ?? id;
}
function toggleMonitor() {
  if (st.monitoring) st.stopMonitor();
  else st.startMonitor(monitorMs);
}
function collabStart() {
  void st.minimizeOthers();
  st.log("协作开始：已请求最小化其他端窗口", "ok");
}

async function send() {
  const text = taskText.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  try {
    if (mode.value === "brain") {
      const ok = await orc.dispatch(text, true);
      st.log(ok ? "总控主脑已接收任务" : "总控主脑未接收（检查模型/网关）", ok ? "ok" : "warn");
      toast.push(ok ? "任务已交给总控主脑" : "主脑未接收，请检查模型配置", 2800);
    } else {
      const lines = text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const ids = lines.map((_, i) => `st-${Date.now()}-${i}`);
      const unmatched = st.assignBySpecialty(lines.map((t, i) => ({ id: ids[i], title: t })));
      const pending = st.subtasks.filter((s) => ids.includes(s.id) && s.status === "pending");
      for (const s of pending) await runSubtask(s);
      st.log(`已下发 ${lines.length} 个子任务（未匹配 ${unmatched}）`, "ok");
      toast.push(`已拆给多端：${lines.length} 个子任务`, 2800);
    }
    taskText.value = "";
  } catch (e) {
    st.log(`下发失败：${e instanceof Error ? e.message : String(e)}`, "err");
  } finally {
    sending.value = false;
  }
}

async function runSubtask(t: { id: string; title: string; endId: string | null; status: string }) {
  if (!t.endId) return;
  const end = st.ends.find((e) => e.id === t.endId);
  if (end?.kind !== "agent") {
    await st.launchEnd(t.endId);
    t.status = "done";
    st.log(`${end?.name ?? t.endId} 已唤起（IDE/模型端人工接管）`, "warn");
    return;
  }
  await st.inject(t.endId, t.id, t.title);
}
</script>

<style scoped>
.cmd-mask {
  position: fixed;
  inset: 0;
  z-index: 4000;
  background: radial-gradient(circle at 50% 0%, var(--surface-1) 0%, var(--surface-1) 60%, var(--surface-1) 100%);
  color: var(--accent);
  overflow: hidden;
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
}
.cmd-bg {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}
.cmd-grid {
  position: absolute;
  inset: -20%;
  background-image: linear-gradient(rgba(0, 243, 255, 0.07) 1px, transparent 1px),
    linear-gradient(90deg, rgba(0, 243, 255, 0.07) 1px, transparent 1px);
  background-size: 46px 46px;
  transform: perspective(600px) rotateX(58deg) translateY(22%);
  transform-origin: center 80%;
  opacity: 0.55;
  animation: gridMove 14s linear infinite;
}
@keyframes gridMove {
  to {
    background-position: 0 46px, 46px 0;
  }
}
.cmd-scan {
  position: absolute;
  left: 0;
  right: 0;
  height: 26%;
  background: linear-gradient(180deg, transparent, rgba(0, 243, 255, 0.06), transparent);
  animation: scan 7s linear infinite;
}
@keyframes scan {
  from {
    top: -30%;
  }
  to {
    top: 110%;
  }
}
.cmd-orb {
  display: none;
  position: absolute;
  border-radius: 50%;
  filter: blur(90px);
  opacity: 0.5;
}
.orb-a {
  width: 520px;
  height: 520px;
  left: -140px;
  top: -160px;
  background: var(--surface-2);
}
.orb-b {
  width: 480px;
  height: 480px;
  right: -120px;
  bottom: -160px;
  background: var(--surface-2);
}
.orb-c {
  width: 360px;
  height: 360px;
  left: 42%;
  top: 55%;
  background: var(--surface-2);
  opacity: 0.28;
}
.cmd-stars {
  position: absolute;
  inset: 0;
  background-image: radial-gradient(rgba(255, 255, 255, 0.5) 1px, transparent 1px);
  background-size: 130px 130px;
  opacity: 0.18;
  animation: stars 20s linear infinite;
}
@keyframes stars {
  to {
    background-position: 130px 260px;
  }
}
.cmd-stage {
  position: relative;
  z-index: 2;
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 14px 18px 10px;
  box-sizing: border-box;
}
.cmd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 2px 12px;
  border-bottom: 1px solid rgba(0, 243, 255, 0.18);
}
.head-left {
  display: flex;
  align-items: center;
  gap: 12px;
}
.head-bolt {
  font-size: 26px;
  color: var(--accent);
  text-shadow: none;
  animation: pulse 2s ease-in-out infinite;
}
@keyframes pulse {
  50% {
    opacity: 0.45;
  }
}
.head-title {
  font-size: 18px;
  font-weight: 800;
  letter-spacing: 3px;
  color: var(--t1);
  text-shadow: none;
}
.head-sub {
  font-size: 12px;
  color: var(--t3);
  margin-top: 2px;
}
.head-right {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
}
.live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--accent);
  font-weight: 700;
  letter-spacing: 1px;
}
.live i,
.foot-live i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: none;
  animation: blink 1.4s ease-in-out infinite;
}
@keyframes blink {
  50% {
    opacity: 0.2;
  }
}
.tick {
  color: var(--t3);
  font-family: Consolas, monospace;
}
.badge {
  padding: 2px 9px;
  border-radius: 10px;
  border: 1px solid rgba(148, 163, 184, 0.4);
  color: var(--t2);
}
.badge.on {
  border-color: rgba(52, 245, 197, 0.5);
  color: var(--accent);
}
.close {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid rgba(0, 243, 255, 0.3);
  background: rgba(0, 243, 255, 0.06);
  color: var(--accent);
  font-size: 14px;
  cursor: pointer;
}
.close:hover {
  background: rgba(0, 243, 255, 0.16);
  color: #fff;
}
.cmd-grid-main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr) 330px;
  gap: 12px;
  padding-top: 12px;
}
.col-left,
.col-center,
.col-right {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.col-left {
  overflow: auto;
}
.panel {
  position: relative;
  background: linear-gradient(180deg, rgba(10, 26, 40, 0.72), rgba(4, 12, 20, 0.72));
  border: 1px solid rgba(0, 243, 255, 0.16);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: none;
  
}
.panel::before {
  content: "";
  position: absolute;
  left: 10px;
  top: -1px;
  width: 46px;
  height: 2px;
  background: linear-gradient(90deg, var(--accent), transparent);
}
.panel-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 1px;
  color: var(--accent);
  margin-bottom: 10px;
}
.hero-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}
.hero {
  border: 1px solid color-mix(in srgb, var(--ac) 28%, transparent);
  border-radius: 8px;
  padding: 8px;
  background: color-mix(in srgb, var(--ac) 6%, transparent);
}
.hero-k {
  font-size: 12px;
  color: var(--t3);
}
.hero-v {
  font-size: 28px;
  font-weight: 800;
  font-family: Consolas, monospace;
  color: var(--ac);
  line-height: 1.1;
  text-shadow: none;
}
.hero-d {
  font-size: 12px;
  color: var(--t3);
  margin-top: 2px;
}
.rings {
  display: flex;
  justify-content: space-between;
  gap: 6px;
}
.ring {
  position: relative;
  width: 74px;
  height: 74px;
}
.ring-svg {
  width: 100%;
  height: 100%;
  transform: rotate(-90deg);
}
.track {
  fill: none;
  stroke: rgba(0, 243, 255, 0.12);
  stroke-width: 7;
}
.val {
  fill: none;
  stroke: var(--rc);
  stroke-width: 7;
  stroke-linecap: round;
  filter: none;
  transition: stroke-dasharray 0.6s ease;
}
.ring-txt {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
}
.ring-txt b {
  font-size: 16px;
  font-family: Consolas, monospace;
  color: var(--t1);
}
.ring-txt span {
  font-size: 12px;
  color: var(--t3);
}
.legend {
  display: flex;
  gap: 14px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--t3);
}
.legend .dot,
.task-dot,
.node-dot {
  display: inline-block;
  border-radius: 50%;
}
.legend .dot {
  width: 7px;
  height: 7px;
  margin-right: 5px;
}
.dot.ok {
  background: var(--accent);
  box-shadow: none;
}
.dot.busy {
  background: var(--c-gold);
  box-shadow: none;
}
.dot.off {
  background: var(--t3);
}
.ctrl-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 7px;
}
.ctrl {
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid rgba(0, 243, 255, 0.24);
  background: rgba(0, 243, 255, 0.05);
  color: var(--accent);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  transition: 0.18s;
}
.ctrl:hover:not(:disabled) {
  background: rgba(0, 243, 255, 0.14);
  border-color: rgba(0, 243, 255, 0.55);
  color: #fff;
}
.ctrl:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.ctrl.primary {
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.22), rgba(232, 121, 249, 0.16));
  border-color: rgba(0, 243, 255, 0.55);
  color: var(--t1);
  font-weight: 700;
}
.ctrl.ghost {
  background: transparent;
}
.ctrl.on {
  border-color: rgba(52, 245, 197, 0.5);
  color: var(--accent);
}
.root {
  margin-top: 8px;
  font-size: 12px;
  color: var(--t3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.root.warn {
  color: var(--c-gold);
}
.merge {
  margin: 8px 0 0;
  max-height: 120px;
  overflow: auto;
  background: rgba(0, 0, 0, 0.35);
  border-radius: 6px;
  padding: 8px;
  font-size: 12px;
  color: var(--t2);
  white-space: pre-wrap;
}
.col-center {
  min-width: 0;
}
.topo {
  position: relative;
  flex: 1;
  min-height: 300px;
  margin: 2px 4px 0;
}
.topo-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.link {
  stroke-width: 0.22;
  stroke-dasharray: 1.6 2.2;
  opacity: 0.5;
  animation: dash 1.6s linear infinite;
}
.link.live {
  opacity: 0.9;
}
.link.busy {
  stroke: var(--c-gold) !important;
  animation-duration: 0.7s;
}
@keyframes dash {
  to {
    stroke-dashoffset: -7.6;
  }
}
.packet {
  fill: var(--accent);
  filter: none;
}
.core {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 170px;
  height: 170px;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  justify-content: center;
}
.core-ring {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 1px solid rgba(0, 243, 255, 0.35);
  animation: spin 12s linear infinite;
}
.core-ring::before,
.core-ring::after {
  content: "";
  position: absolute;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: none;
}
.core-ring::before {
  top: -3px;
  left: 50%;
}
.core-ring::after {
  bottom: -3px;
  left: 50%;
}
.core-ring.r2 {
  inset: 16px;
  border-style: dashed;
  border-color: rgba(232, 121, 249, 0.4);
  animation-direction: reverse;
  animation-duration: 18s;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.core-inner {
  width: 128px;
  height: 128px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(0, 243, 255, 0.18), rgba(3, 10, 18, 0.9) 70%);
  border: 1px solid rgba(0, 243, 255, 0.5);
  box-shadow: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
}
.core.busy .core-inner {
  border-color: rgba(245, 158, 11, 0.7);
  box-shadow: none;
}
.core-name {
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 2px;
  color: var(--t1);
}
.core-sub {
  font-size: 12px;
  color: var(--t3);
}
.core-num {
  font-size: 24px;
  font-family: Consolas, monospace;
  font-weight: 800;
  color: var(--accent);
  text-shadow: none;
}
.core-num span {
  font-size: 13px;
  color: var(--t3);
}
.node {
  position: absolute;
  transform: translate(-50%, -50%);
  min-width: 92px;
  max-width: 132px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid rgba(0, 243, 255, 0.28);
  background: rgba(6, 18, 28, 0.86);
  color: var(--accent);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 1px;
  text-align: left;
  transition: 0.18s;
}
.node:hover,
.node.sel {
  border-color: rgba(0, 243, 255, 0.8);
  box-shadow: none;
  transform: translate(-50%, -50%) scale(1.05);
  z-index: 3;
}
.node.busy {
  border-color: rgba(245, 158, 11, 0.75);
  box-shadow: none;
}
.node.offline {
  opacity: 0.42;
  border-color: rgba(71, 85, 105, 0.6);
}
.node-dot {
  width: 7px;
  height: 7px;
  background: var(--accent);
  box-shadow: none;
}
.node.busy .node-dot {
  background: var(--c-gold);
  box-shadow: none;
}
.node.offline .node-dot {
  background: var(--t3);
  box-shadow: none;
}
.node-name {
  font-size: 13px;
  font-weight: 700;
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node-meta {
  font-size: 12px;
  color: var(--t3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node-pid {
  font-size: 12px;
  font-family: Consolas, monospace;
  color: var(--t3);
}
.detail {
  border: 1px solid rgba(0, 243, 255, 0.24);
  border-radius: 9px;
  padding: 9px 11px;
  background: rgba(4, 14, 22, 0.86);
}
.detail-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}
.detail-name {
  font-weight: 800;
  color: var(--t1);
}
.detail-kind {
  color: var(--t3);
}
.detail-status {
  color: var(--accent);
}
.detail-status.busy {
  color: var(--c-gold);
}
.detail-status.offline {
  color: var(--t3);
}
.detail-close {
  margin-left: auto;
  border: 1px solid rgba(0, 243, 255, 0.28);
  background: transparent;
  color: var(--accent);
  border-radius: 6px;
  font-size: 12px;
  padding: 2px 8px;
  cursor: pointer;
}
.detail-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 6px;
  font-size: 12px;
  color: var(--t3);
}
.detail-row em {
  font-style: normal;
  padding: 1px 7px;
  border-radius: 4px;
  background: rgba(0, 243, 255, 0.08);
  border: 1px solid rgba(0, 243, 255, 0.2);
  color: var(--accent);
}
.detail-row em.gw {
  color: var(--accent);
  border-color: rgba(52, 245, 197, 0.3);
}
.detail-row.path {
  font-family: Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.detail-actions {
  display: flex;
  gap: 7px;
  margin-top: 8px;
}
.mini {
  border: 1px solid rgba(0, 243, 255, 0.26);
  background: rgba(0, 243, 255, 0.06);
  color: var(--accent);
  border-radius: 6px;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
}
.mini:hover:not(:disabled) {
  background: rgba(0, 243, 255, 0.16);
}
.mini:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.detail-out {
  margin-top: 8px;
  max-height: 64px;
  overflow: auto;
  font-family: Consolas, monospace;
  font-size: 12px;
  color: var(--t2);
  background: rgba(0, 0, 0, 0.35);
  border-radius: 6px;
  padding: 6px 8px;
  white-space: pre-wrap;
}
.pipeline {
  flex: 0 0 auto;
  max-height: 168px;
  overflow: auto;
}
.empty {
  font-size: 12px;
  color: var(--t3);
  padding: 4px 0;
}
.tasks {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.task {
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr) 90px 90px 52px;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.task-dot {
  width: 7px;
  height: 7px;
  background: var(--t3);
}
.task.running .task-dot {
  background: var(--c-gold);
  box-shadow: none;
}
.task.done .task-dot {
  background: var(--accent);
  box-shadow: none;
}
.task.failed .task-dot {
  background: var(--c-alert);
  box-shadow: none;
}
.task-title {
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-end {
  color: var(--t3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-bar {
  height: 5px;
  border-radius: 3px;
  background: rgba(0, 243, 255, 0.1);
  overflow: hidden;
}
.task-bar i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.5s ease;
}
.task-state {
  color: var(--t3);
  text-align: right;
}
.task.done .task-state {
  color: var(--accent);
}
.task.failed .task-state {
  color: var(--c-alert);
}
.console textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  background: rgba(0, 0, 0, 0.4);
  border: 1px solid rgba(0, 243, 255, 0.22);
  border-radius: 7px;
  color: var(--accent);
  font-size: 13px;
  font-family: Consolas, "Microsoft YaHei", monospace;
  padding: 8px;
  outline: none;
}
.console textarea:focus {
  border-color: rgba(0, 243, 255, 0.6);
  box-shadow: none;
}
.console-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.seg {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--t3);
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid rgba(0, 243, 255, 0.16);
  cursor: pointer;
}
.seg.on {
  color: var(--t1);
  border-color: rgba(0, 243, 255, 0.55);
  background: rgba(0, 243, 255, 0.1);
}
.seg input {
  display: none;
}
.send {
  margin-left: auto;
  padding: 7px 16px;
  border-radius: 7px;
  border: 1px solid rgba(0, 243, 255, 0.6);
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.28), rgba(232, 121, 249, 0.24));
  color: var(--t1);
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
}
.send:hover:not(:disabled) {
  filter: brightness(1.15);
}
.send:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.hint {
  margin-top: 6px;
  font-size: 12px;
  color: var(--t3);
}
.stream {
  flex: 1;
  min-height: 120px;
  display: flex;
  flex-direction: column;
}
.stream-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.stream-line {
  display: flex;
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;
  border-left: 2px solid rgba(0, 243, 255, 0.3);
  padding-left: 7px;
}
.stream-line.ok {
  border-color: var(--accent);
}
.stream-line.warn {
  border-color: var(--c-gold);
}
.stream-line.err {
  border-color: var(--c-alert);
}
.stream-ts {
  flex: 0 0 auto;
  font-family: Consolas, monospace;
  color: var(--t3);
}
.stream-msg {
  color: var(--t2);
}
.health-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--t3);
  padding: 3px 0;
}
.health-row b {
  color: var(--accent);
  font-family: Consolas, monospace;
  font-weight: 600;
}
.health-row b.ok {
  color: var(--accent);
}
.health-row b.warn {
  color: var(--c-gold);
}
.cmd-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 8px;
  margin-top: 8px;
  border-top: 1px solid rgba(0, 243, 255, 0.14);
  font-size: 12px;
  color: var(--t3);
}
.foot-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--accent);
}
.cmd-enter-active,
.cmd-leave-active {
  transition: opacity 0.22s ease;
}
.cmd-enter-from,
.cmd-leave-to {
  opacity: 0;
}
@media (max-width: 1200px) {
  .cmd-grid-main {
    grid-template-columns: 240px minmax(0, 1fr) 280px;
  }
}
@media (max-width: 980px) {
  .cmd-grid-main {
    grid-template-columns: 1fr;
    overflow: auto;
  }
  .col-left,
  .col-right {
    overflow: visible;
  }
}
</style>
