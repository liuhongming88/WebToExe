<!-- V9.2 HTML 演示：把幻灯片做成网页（不是 PPT 升级版，而是「活的体验」）。
     输入主题 → AI 生成整套单文件 HTML → 内置浏览器 iframe 直接放映
     （键盘翻页 / 可交互 / 可全屏 / 可保存到项目 / 可复制源码）。 -->
<template>
  <div class="hd">
    <!-- 生成区 -->
    <div class="hd-head">
      <div class="hd-title">
        <span class="hd-bolt">◈</span>
        <div>
          <div class="hd-name">HTML 产物 · 幻灯片 / 实时看板 / 指令调度</div>
          <div class="hd-sub">不止幻灯片：可接平台实时数据做成活看板，也可在页面里直接下发任务调度多端</div>
        </div>
      </div>
      <div class="hd-actions">
        <button class="hd-btn" @click="full = true" :disabled="!st.ready">全屏放映</button>
        <button class="hd-btn" @click="save" :disabled="!st.ready">保存到项目</button>
        <button class="hd-btn" @click="st.download()" :disabled="!st.ready">下载 HTML</button>
      </div>
    </div>

    <div class="hd-form">
      <textarea
        v-model="st.topic"
        rows="2"
        spellcheck="false"
        placeholder="输入演示主题，例如：WebToExe 多端协同产品发布 / 2026 年度技术复盘 / 儿童 AI 编程课"
        @keydown.ctrl.enter.prevent="run"
      />
      <div class="hd-row">
        <span class="hd-label">形态</span>
        <button
          v-for="k in kinds"
          :key="k.id"
          class="hd-style"
          :class="{ on: st.kind === k.id }"
          :title="k.desc"
          @click="st.setKind(k.id)"
        >
          <i class="kind-ico">{{ k.icon }}</i>{{ k.name }}
        </button>
      </div>
      <div class="hd-row">
        <span class="hd-label">风格</span>
        <button
          v-for="s in styles"
          :key="s.id"
          class="hd-style"
          :class="{ on: st.style === s.id }"
          :title="s.hint"
          @click="st.setStyle(s.id)"
        >
          <i :style="{ background: s.accent }"></i>{{ s.name }}
        </button>
        <template v-if="st.kind === 'slides'">
          <span class="hd-label">页数</span>
          <input v-model.number="st.slides" class="hd-num" type="number" min="3" max="20" />
        </template>
        <span v-else class="hd-live-note"><i></i> 实时形态：平台持续推送数据 / 接收指令</span>
        <button class="hd-generate" :disabled="st.generating || !st.topic.trim()" @click="run">
          {{ st.generating ? "生成中…" : st.kind === "slides" ? "生成整套 HTML" : "生成" + st.kindDef.name }}
        </button>
      </div>
      <div class="hd-hints">
        <span v-for="ex in examples" :key="ex" class="hd-chip" @click="st.topic = ex">{{ ex }}</span>
      </div>
    </div>

    <!-- 生成进度 -->
    <div v-if="st.generating" class="hd-progress">
      <div class="hd-progress-bar"><i :style="{ width: st.progress + '%' }"></i></div>
      <div class="hd-progress-txt">{{ st.stage }} · {{ st.progress }}%</div>
    </div>

    <!-- 提示 / 错误 -->
    <div v-if="st.error" class="hd-error" :class="{ warn: st.fallbackUsed }">{{ st.error }}</div>

    <!-- 预览 -->
    <div class="hd-preview" :class="{ empty: !st.ready }">
      <template v-if="st.ready">
        <div class="hd-frame-bar">
          <span>{{ st.topic || "未命名演示" }}</span>
          <span class="hd-frame-meta">
            {{ st.kindDef.name }} ·
            {{ st.kind === "slides" ? `${st.slides} 页 · ${st.styleDef.name}` : `${st.styleDef.name} · 实时` }}{{ st.fallbackUsed ? " · 内置模板" : "" }}
          </span>
          <button class="hd-mini" @click="copyHtml">复制 HTML</button>
          <button class="hd-mini" @click="full = true">放映</button>
        </div>
        <iframe
          ref="previewFrame"
          class="hd-frame"
          :srcdoc="st.html"
          sandbox="allow-scripts allow-same-origin allow-popups"
          title="HTML 演示预览"
        />
      </template>
      <div v-else class="hd-empty">
        <div class="hd-empty-orb"></div>
        <div class="hd-empty-title">把主题变成一场「活」的演示</div>
        <div class="hd-empty-sub">
          单文件 HTML · 键盘翻页 · 可交互图表 · 手机电脑通吃 · 平台内置浏览器直接放映
        </div>
      </div>
    </div>

    <!-- 历史 -->
    <div v-if="st.history.length" class="hd-history">
      <span class="hd-label">最近生成</span>
      <button v-for="h in st.history" :key="h.ts" class="hd-chip" @click="reuse(h)">
        {{ h.topic }} · {{ h.kind === "dashboard" ? "看板" : h.kind === "console" ? "调度" : `${h.slides}页` }}
      </button>
    </div>

    <!-- 全屏放映 -->
    <Teleport to="body">
      <Transition name="hd-fade">
        <div v-if="full && st.ready" class="hd-full">
          <div class="hd-full-bar">
            <span class="hd-full-title">{{ st.topic || "HTML 演示" }}</span>
            <span class="hd-full-tip">
              {{ st.kind === "slides" ? "放映中 · 在页面内用 ← → / 空格翻页" : "实时形态 · 平台数据同步中，可在页面内直接操作" }}
            </span>
            <button class="hd-mini" @click="copyHtml">复制 HTML</button>
            <button class="hd-mini" @click="save">保存到项目</button>
            <button class="hd-mini" @click="st.download()">下载</button>
            <button class="hd-close" @click="full = false">✕ 退出放映</button>
          </div>
          <iframe
            ref="fullFrame"
            class="hd-full-frame"
            :srcdoc="st.html"
            sandbox="allow-scripts allow-same-origin allow-popups"
            allow="fullscreen"
            title="HTML 演示全屏"
          />
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  useHtmlDeckStore,
  DECK_STYLES,
  DECK_KINDS,
  type DeckHistoryItem,
} from "../../stores/htmlDeck";
import { useMultiEndStore } from "../../stores/multiEnd";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useProjectStore } from "../../stores/project";
import { useToastStore } from "../../stores/toast";

const st = useHtmlDeckStore();
const me = useMultiEndStore();
const orc = useOrchestratorStore();
const proj = useProjectStore();
const toast = useToastStore();
const full = ref(false);
const styles = DECK_STYLES;
const kinds = DECK_KINDS;
const previewFrame = ref<HTMLIFrameElement | null>(null);
const fullFrame = ref<HTMLIFrameElement | null>(null);
const examples = ["多端协同产品发布", "2026 年度技术复盘", "儿童 AI 编程第一课", "数据大屏驾驶舱"];
let liveTimer: ReturnType<typeof setInterval> | null = null;

function run() {
  void st.generate();
}
function reuse(h: DeckHistoryItem) {
  st.topic = h.topic;
  void st.generate(h.topic, h.style, h.slides, h.kind ?? "slides");
}
async function save() {
  const r = await st.saveToProject();
  if (r.ok) toast.push(`已保存：${r.path}`, 3200);
  else toast.push(r.error ?? "保存失败", 3200);
}
async function copyHtml() {
  try {
    await navigator.clipboard.writeText(st.html);
    toast.push("HTML 源码已复制", 2200);
  } catch {
    toast.push("复制失败，请用「下载 HTML」", 2600);
  }
}

/* ---------- 实时形态：平台 ⇄ HTML 双向消息桥 ---------- */

type LiveStats = { total: number; online: number; busy: number; done: number; failed: number };

function endStatus(id: string): "idle" | "busy" | "queue" | "offline" {
  const r = me.runtime[id];
  if (r?.status === "busy") return "busy";
  if (r?.status === "queue") return "queue";
  const e = me.ends.find((x) => x.id === id);
  if (r?.pid || e?.processAlive || e?.pid) return "idle";
  return "offline";
}
function kindLabel(k: string): string {
  return k === "model" ? "模型端" : k === "agent" ? "Agent端" : "IDE端";
}
function liveStats(): LiveStats {
  const total = me.ends.length;
  const online = me.ends.filter((e) => endStatus(e.id) !== "offline").length;
  return {
    total,
    online,
    busy: me.ends.filter((e) => endStatus(e.id) === "busy").length,
    done: me.subtasks.filter((s) => s.status === "done").length,
    failed: me.subtasks.filter((s) => s.status === "failed").length,
  };
}
function buildLivePayload() {
  const stats = liveStats();
  return {
    ts: Date.now(),
    projectRoot: proj.root || "未选择项目根",
    stats: { total: stats.total, online: stats.online, busy: stats.busy, done: stats.done, failed: stats.failed },
    ends: me.ends.map((e) => ({
      id: e.id,
      name: e.name,
      kindLabel: kindLabel(e.kind),
      status: endStatus(e.id),
      pid: e.pid ?? me.runtime[e.id]?.pid ?? null,
    })),
    subtasks: me.subtasks.map((s) => ({ id: s.id, title: s.title, status: s.status })),
    events: me.events,
  };
}
function postToDecks(msg: Record<string, unknown>) {
  for (const el of [previewFrame.value, fullFrame.value]) {
    try {
      el?.contentWindow?.postMessage({ __wte: true, ...msg }, "*");
    } catch {
      /* iframe 未就绪时忽略 */
    }
  }
}
function pushLiveData() {
  if (!st.ready || !st.needsLiveData) return;
  postToDecks({ type: "data", payload: buildLivePayload() });
}

async function handleDispatch(payload: { mode?: string; text?: string }) {
  const text = (payload?.text ?? "").trim();
  if (!text) return;
  if (payload?.mode === "brain") {
    const ok = await orc.dispatch(text, true);
    me.log(ok ? "看板指令 → 总控主脑已接收" : "看板指令 → 主脑未接收", ok ? "ok" : "warn");
    toast.push(ok ? "已交给总控主脑" : "主脑未接收，请检查模型配置", 2800);
  } else {
    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const ids = lines.map((_, i) => `st-${Date.now()}-${i}`);
    const unmatched = me.assignBySpecialty(
      lines.map((t, i) => ({ id: ids[i], title: t })),
    );
    const pending = me.subtasks.filter((s) => ids.includes(s.id) && s.status === "pending");
    for (const s of pending) {
      if (!s.endId) continue;
      const end = me.ends.find((e) => e.id === s.endId);
      if (end?.kind !== "agent") {
        await me.launchEnd(s.endId);
        s.status = "done";
      } else {
        await me.inject(s.endId, s.id, s.title);
      }
    }
    me.log(`看板指令下发 ${lines.length} 个子任务（未匹配 ${unmatched}）`, "ok");
    toast.push(`已拆给多端：${lines.length} 个子任务`, 2800);
  }
  pushLiveData();
}
async function handleAction(action?: string) {
  if (action === "discover") await me.discover();
  else if (action === "collab") {
    await me.minimizeOthers();
    me.log("看板协作开始：已最小化其他端", "ok");
  } else if (action === "merge") me.mergeOutputs();
  pushLiveData();
}
function onDeckMessage(ev: MessageEvent) {
  // 只信任本面板自己渲染的 deck iframe，拒绝其它窗口/iframe 伪造的 {__wte:true} 指令，
  // 防止任意内嵌内容冒充调度台下发任务或触发协作/合并。
  const src = ev.source;
  const isDeck =
    src === previewFrame.value?.contentWindow || src === fullFrame.value?.contentWindow;
  if (!isDeck) return;
  const d = ev.data as Record<string, unknown> | null;
  if (!d || d.__wte !== true) return;
  if (d.type === "ready") pushLiveData();
  else if (d.type === "dispatch") void handleDispatch((d.payload ?? {}) as { mode?: string; text?: string });
  else if (d.type === "action") void handleAction((d.payload as { action?: string } | undefined)?.action);
}

function startLive() {
  if (liveTimer !== null) return;
  if (!me.detectedAt) void me.discover(true, true);
  liveTimer = setInterval(() => {
    void me.discover(true, true).then(() => pushLiveData());
  }, 4000);
}
function stopLive() {
  if (liveTimer !== null) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

watch(
  () => [st.ready, st.needsLiveData] as const,
  ([ready, live]) => {
    if (ready && live) {
      startLive();
      setTimeout(pushLiveData, 120);
    } else {
      stopLive();
    }
  },
  { immediate: true },
);

onMounted(() => window.addEventListener("message", onDeckMessage));
onBeforeUnmount(() => {
  window.removeEventListener("message", onDeckMessage);
  stopLive();
});
</script>

<style scoped>
.hd {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: #cfeaf5;
}
.hd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.hd-title {
  display: flex;
  align-items: center;
  gap: 10px;
}
.hd-bolt {
  font-size: 24px;
  color: var(--accent);
  text-shadow: 0 0 16px rgba(0, 243, 255, 0.7);
}
.hd-name {
  font-size: 16px;
  font-weight: 800;
  color: #e6feff;
  letter-spacing: 1px;
}
.hd-sub {
  font-size: 12px;
  color: #6f9db3;
  margin-top: 2px;
}
.hd-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.hd-btn,
.hd-generate,
.hd-mini,
.hd-close {
  border-radius: 7px;
  border: 1px solid rgba(0, 243, 255, 0.35);
  background: rgba(0, 243, 255, 0.06);
  color: #bfe9f5;
  font-size: 13px;
  padding: 7px 12px;
  cursor: pointer;
}
.hd-btn:hover:not(:disabled),
.hd-mini:hover,
.hd-generate:hover:not(:disabled) {
  background: rgba(0, 243, 255, 0.16);
  color: #fff;
}
.hd-btn:disabled,
.hd-generate:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.hd-form {
  background: linear-gradient(180deg, rgba(10, 26, 40, 0.7), rgba(4, 12, 20, 0.7));
  border: 1px solid rgba(0, 243, 255, 0.18);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.hd-form textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  background: rgba(0, 0, 0, 0.4);
  border: 1px solid rgba(0, 243, 255, 0.22);
  border-radius: 7px;
  color: #d8f8ff;
  font-size: 14px;
  padding: 9px;
  outline: none;
}
.hd-form textarea:focus {
  border-color: rgba(0, 243, 255, 0.6);
  box-shadow: 0 0 14px rgba(0, 243, 255, 0.14);
}
.hd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.hd-label {
  font-size: 12px;
  color: #6f9db3;
}
.hd-style {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid rgba(0, 243, 255, 0.18);
  background: transparent;
  color: #8fb8c8;
  border-radius: 7px;
  font-size: 12px;
  padding: 5px 9px;
  cursor: pointer;
}
.hd-style i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  box-shadow: 0 0 8px currentColor;
}
.hd-style i.kind-ico {
  width: auto;
  height: auto;
  border-radius: 0;
  box-shadow: none;
  font-style: normal;
  color: #7fe3ff;
  font-size: 13px;
  line-height: 1;
}
.hd-live-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--accent);
  margin-left: 4px;
}
.hd-live-note i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
  animation: hdBlink 1.4s ease-in-out infinite;
}
@keyframes hdBlink {
  50% {
    opacity: 0.2;
  }
}
.hd-style.on {
  color: #e6feff;
  border-color: rgba(0, 243, 255, 0.6);
  background: rgba(0, 243, 255, 0.1);
}
.hd-num {
  width: 58px;
  background: rgba(0, 0, 0, 0.4);
  border: 1px solid rgba(0, 243, 255, 0.22);
  border-radius: 6px;
  color: #d8f8ff;
  padding: 4px 6px;
  font-size: 13px;
}
.hd-generate {
  margin-left: auto;
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.3), rgba(232, 121, 249, 0.24));
  border-color: rgba(0, 243, 255, 0.6);
  color: #eaffff;
  font-weight: 700;
}
.hd-hints {
  display: flex;
  gap: 7px;
  flex-wrap: wrap;
}
.hd-chip {
  border: 1px solid rgba(232, 121, 249, 0.25);
  background: rgba(232, 121, 249, 0.05);
  color: #c9a8f5;
  border-radius: 12px;
  font-size: 12px;
  padding: 3px 9px;
  cursor: pointer;
}
.hd-chip:hover {
  background: rgba(232, 121, 249, 0.14);
  color: #f3e6ff;
}
.hd-progress {
  border: 1px solid rgba(0, 243, 255, 0.24);
  background: rgba(0, 243, 255, 0.05);
  border-radius: 8px;
  padding: 8px 10px;
}
.hd-progress-bar {
  height: 6px;
  border-radius: 3px;
  background: rgba(0, 243, 255, 0.1);
  overflow: hidden;
}
.hd-progress-bar i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, var(--accent), var(--accent));
  transition: width 0.35s ease;
}
.hd-progress-txt {
  margin-top: 6px;
  font-size: 12px;
  color: #8fb8c8;
}
.hd-error {
  border: 1px solid rgba(248, 113, 113, 0.4);
  background: rgba(127, 29, 29, 0.18);
  color: #fca5a5;
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
}
.hd-error.warn {
  border-color: rgba(245, 158, 11, 0.4);
  background: rgba(120, 53, 15, 0.18);
  color: #fbbf24;
}
.hd-preview {
  border: 1px solid rgba(0, 243, 255, 0.2);
  border-radius: 10px;
  overflow: hidden;
  background: #03070d;
  min-height: 360px;
  display: flex;
  flex-direction: column;
}
.hd-preview.empty {
  min-height: 300px;
}
.hd-frame-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  background: rgba(0, 243, 255, 0.05);
  border-bottom: 1px solid rgba(0, 243, 255, 0.14);
  font-size: 12px;
  color: #cfeaf5;
}
.hd-frame-bar > span:first-child {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hd-frame-meta {
  color: #6f9db3;
}
.hd-frame-bar .hd-mini {
  margin-left: auto;
}
.hd-frame-bar .hd-mini + .hd-mini {
  margin-left: 0;
}
.hd-frame {
  width: 100%;
  flex: 1;
  min-height: 380px;
  border: 0;
  background: #03070d;
}
.hd-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  position: relative;
  overflow: hidden;
}
.hd-empty-orb {
  width: 90px;
  height: 90px;
  border-radius: 50%;
  border: 1px solid rgba(0, 243, 255, 0.45);
  box-shadow: 0 0 40px rgba(0, 243, 255, 0.25), inset 0 0 30px rgba(232, 121, 249, 0.18);
  animation: hdSpin 9s linear infinite;
}
@keyframes hdSpin {
  to {
    transform: rotate(360deg);
  }
}
.hd-empty-title {
  font-size: 16px;
  font-weight: 700;
  color: #e6feff;
}
.hd-empty-sub {
  font-size: 12px;
  color: #6f9db3;
  max-width: 460px;
  text-align: center;
  line-height: 1.7;
}
.hd-history {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.hd-full {
  position: fixed;
  inset: 0;
  z-index: 4200;
  background: #010204;
  display: flex;
  flex-direction: column;
}
.hd-full-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  background: rgba(4, 14, 22, 0.96);
  border-bottom: 1px solid rgba(0, 243, 255, 0.2);
}
.hd-full-title {
  font-size: 13px;
  font-weight: 700;
  color: #e6feff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hd-full-tip {
  font-size: 12px;
  color: #6f9db3;
}
.hd-full-bar .hd-mini:first-of-type {
  margin-left: auto;
}
.hd-close {
  margin-left: 4px;
  border-color: rgba(248, 113, 113, 0.45);
  color: #fca5a5;
}
.hd-full-frame {
  flex: 1;
  width: 100%;
  border: 0;
  background: #03070d;
}
.hd-fade-enter-active,
.hd-fade-leave-active {
  transition: opacity 0.2s ease;
}
.hd-fade-enter-from,
.hd-fade-leave-to {
  opacity: 0;
}
</style>
