<!-- V9.1 多端协同面板：平台=总控，把本机同类型 AI 编译软件接成「多端」。
     核心：发现/列表 → 侧重派活或人工勾选 → 自定义添加 → 一键启动 →
     协作开始自动最小化其他端窗口 → 各端独立 _multi/<endId>/ 干活 →
     合并产物 → 统一编译；多端协同状态一屏看清。 -->
<template>
  <div class="me">
    <!-- 顶部动作条 -->
    <div class="me-toolbar">
      <button class="me-btn dash" @click="dashOpen = true">🛰 打开总控实时大屏</button>
      <button class="me-btn primary" :disabled="st.discovering" @click="discover">
        {{ st.discovering ? "扫描中…" : "发现本机多端" }}
      </button>
      <button class="me-btn" :disabled="!onlineEnds" @click="launchAll">▶ 一键启动全部</button>
      <button class="me-btn" :disabled="!onlineEnds" @click="collabStart">
        🤝 协作开始（最小化其他端）
      </button>
      <button class="me-btn ghost" :disabled="!st.mergeSummary" @click="copyMerge">⧉ 复制合并摘要</button>
      <span v-if="st.detectedAt" class="me-detected">
        最近扫描 {{ new Date(st.detectedAt).toLocaleTimeString() }} · TICK {{ st.tick }} · 已装 {{ st.foundEnds.length }} · 在线
        {{ onlineEnds }} · 忙 {{ st.busyEnds.length }}
      </span>
    </div>

    <!-- 多端列表 -->
    <div class="me-block">
      <div class="me-block-head">多端列表（{{ st.ends.length }}）</div>
      <div v-if="!st.ends.length" class="me-empty">尚未发现多端，点「发现本机多端」扫描。</div>
      <div v-else class="me-list">
        <div v-for="e in st.ends" :key="e.id" class="me-card" :class="{ off: !e.found }">
          <div class="me-card-head">
            <span class="me-name">{{ e.name }}</span>
            <span class="me-badge" :class="e.kind">{{ kindLabel(e.kind) }}</span>
            <span class="me-badge src" :class="e.source">{{ srcLabel(e.source) }}</span>
            <span class="me-status" :class="statusOf(e.id)">{{ statusLabel(e.id) }}</span>
            <span v-if="e.cliVersion" class="me-ver">{{ e.cliVersion }}</span>
          </div>
          <div class="me-spec">
            <span class="me-spec-label">侧重</span>
            <code v-for="s in e.specialty" :key="s" class="me-chip">{{ s }}</code>
            <span v-if="e.providerRef" class="me-chip provider">网关 {{ e.providerRef }}</span>
            <span v-if="e.exePath" class="me-path" :title="e.exePath">{{ e.exePath }}</span>
          </div>
          <div v-if="e.note" class="me-note">{{ e.note }}</div>
          <div class="me-actions">
            <button class="me-btn sm" :disabled="st.launching" @click="st.launchEnd(e.id)">
              ▶ 启动
            </button>
            <button
              class="me-btn sm"
              :disabled="!st.runtime[e.id]?.pid"
              :title="st.runtime[e.id]?.pid ? `聚焦 pid ${st.runtime[e.id]?.pid}` : '未启动'"
              @click="st.focusEnd(e.id)"
            >
              🎯 聚焦
            </button>
            <button class="me-btn sm" :disabled="!e.found" @click="st.minimizeOthers(e.id)">
              ⤓ 最小化
            </button>
            <button
              v-if="e.source === 'custom'"
              class="me-btn sm danger"
              @click="st.removeCustom(e.id)"
            >
              🗑
            </button>
          </div>
          <div v-if="st.runtime[e.id]?.lastOutput" class="me-output">
            {{ st.runtime[e.id]?.lastOutput }}
          </div>
        </div>
      </div>
    </div>

    <!-- 自定义添加 -->
    <div class="me-block">
      <div class="me-block-head">自定义添加端（补漏）</div>
      <div class="me-form">
        <input v-model="cname" placeholder="名称（如 我的Agent）" spellcheck="false" />
        <select v-model="ckind">
          <option value="agent">agent（CLI 可注入）</option>
          <option value="model">model（API 模型端）</option>
          <option value="ide">ide（IDE 端）</option>
        </select>
        <input v-model="cexe" placeholder="可执行路径或命令（%LOCALAPPDATA%\\... 或 opencode）" spellcheck="false" />
        <input v-model="cspec" placeholder="侧重（逗号分隔，如 cpp,backend）" spellcheck="false" />
        <button class="me-btn primary" :disabled="!cname" @click="addCustom">➕ 添加</button>
      </div>
    </div>

    <!-- 派活区 -->
    <div class="me-block">
      <div class="me-block-head">派活（按侧重自动 / 人工勾选）</div>
      <div class="me-form">
        <textarea
          v-model="taskInput"
          rows="2"
          placeholder="粘贴或输入子任务（每行一个，如：编译后端 C++ 模块；编写前端大屏页面；写产品文案）"
          spellcheck="false"
        />
        <button class="me-btn primary" :disabled="!taskInput.trim()" @click="autoAssign">
          🤖 按侧重自动派活
        </button>
      </div>
      <div v-if="st.subtasks.length" class="me-tasks">
        <div v-for="t in st.subtasks" :key="t.id" class="me-task">
          <span class="me-task-title">{{ t.title }}</span>
          <select
            :value="t.endId ?? ''"
            @change="st.assignManual(t.id, ($event.target as HTMLSelectElement).value)"
          >
            <option value="">未派端</option>
            <option v-for="e in st.ends" :key="e.id" :value="e.id" :disabled="!e.found">
              {{ e.name }}{{ e.found ? "" : "（未装）" }}
            </option>
          </select>
          <span class="me-task-status" :class="t.status">{{ taskLabel(t.status) }}</span>
          <button
            class="me-btn sm"
            :disabled="!t.endId || t.status === 'running'"
            @click="runSubtask(t)"
          >
            ▶ 执行
          </button>
        </div>
      </div>
    </div>

    <!-- 任务目录 + 合并 -->
    <div class="me-block">
      <div class="me-block-head">
        各端任务目录与合并
        <span v-if="proj.root" class="me-root" :title="proj.root">{{ proj.root }}</span>
        <span v-else class="me-root warn">未选项目根（选项目后才可注入/合并）</span>
      </div>
      <div class="me-merge-actions">
        <button class="me-btn" :disabled="!st.subtasks.length" @click="st.mergeOutputs()">
          ⧉ 合并产物到主目录并统一构建
        </button>
        <span class="me-merge-tip">各端独立 <code>_multi/&lt;endId&gt;/&lt;taskId&gt;/</code>，逐端验收后并入 <code>&lt;root&gt;/</code></span>
      </div>
      <pre v-if="st.mergeSummary" class="me-summary">{{ st.mergeSummary }}</pre>
    </div>

    <!-- 日志 -->
    <div class="me-block">
      <div class="me-block-head">派发日志</div>
      <div v-if="!st.logs.length" class="me-empty">无日志。点「发现本机多端」开始。</div>
      <div v-else class="me-log">
        <div v-for="(l, i) in st.logs" :key="i" class="me-log-line">{{ l }}</div>
      </div>
    </div>

    <!-- 全屏总控实时大屏 -->
    <MultiEndDashboard :visible="dashOpen" @close="dashOpen = false" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useMultiEndStore, type EndRuntimeStatus } from "../../stores/multiEnd";
import { useProjectStore } from "../../stores/project";
import MultiEndDashboard from "./MultiEndDashboard.vue";

const st = useMultiEndStore();
const proj = useProjectStore();

const onlineEnds = computed(() => st.onlineEnds.length);
const dashOpen = ref(false);
const taskInput = ref("");
const cname = ref("");
const ckind = ref<"agent" | "model" | "ide">("agent");
const cexe = ref("");
const cspec = ref("");

onMounted(() => {
  if (!st.detectedAt) void st.discover();
});

// 有子任务开始并行执行 → 自动弹出总控大屏（无需用户逐端查看）
watch(
  () => st.busyEnds.length,
  (n, old) => {
    if (n > 0 && !old) {
      dashOpen.value = true;
      st.log("检测到多端并行执行，已自动打开总控大屏", "ok");
    }
  },
);

function discover() {
  void st.discover();
}
function launchAll() {
  for (const e of st.onlineEnds) void st.launchEnd(e.id);
}
function collabStart() {
  void st.minimizeOthers();
}
function copyMerge() {
  void navigator.clipboard?.writeText(st.mergeSummary);
}
function addCustom() {
  const id = `custom-${Date.now()}`;
  st.addCustom({
    id,
    name: cname.value.trim(),
    kind: ckind.value,
    processAlive: false,
    exePath: cexe.value.trim() || null,
    cliCmd: null,
    cliVersion: null,
    providerRef: null,
    specialty: cspec.value.split(",").map((s) => s.trim()).filter(Boolean),
    note: "自定义端",
  });
  cname.value = "";
  cexe.value = "";
  cspec.value = "";
}
function autoAssign() {
  const lines = taskInput.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  st.assignBySpecialty(lines.map((t, i) => ({ id: `st-${Date.now()}-${i}`, title: t })));
  taskInput.value = "";
}
function runSubtask(t: { id: string; title: string; endId: string | null; status: string }) {
  if (!t.endId) return;
  const end = st.ends.find((e) => e.id === t.endId);
  // model/ide 端无 CLI 注入：仅启动并记录（深度注入逐个补适配器）
  if (end?.kind !== "agent") {
    void st.launchEnd(t.endId);
    t.status = "failed";
    return;
  }
  void st.inject(t.endId, t.id, t.title);
}

function kindLabel(k: string) {
  return k === "model" ? "模型端" : k === "agent" ? "Agent端" : "IDE端";
}
function srcLabel(s: string) {
  return s === "preset" ? "预置" : s === "custom" ? "自定义" : "发现";
}
function statusOf(id: string): EndRuntimeStatus {
  const r = st.runtime[id];
  if (r?.status === "busy") return "busy";
  if (r?.status === "queue") return "queue";
  const e = st.ends.find((x) => x.id === id);
  if (r?.pid || e?.processAlive) return "idle";
  return "offline";
}
function statusLabel(id: string) {
  const s = statusOf(id);
  return s === "busy" ? "忙" : s === "queue" ? "排队" : s === "idle" ? "空闲" : "离线";
}
function taskLabel(s: string) {
  return s === "running" ? "执行中" : s === "done" ? "完成" : s === "failed" ? "失败" : "待派";
}
</script>

<style scoped>
.me {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.me-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.me-btn {
  background: var(--surface-1);
  color: var(--t1);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 13px;
  cursor: pointer;
}
.me-btn:hover:not(:disabled) {
  background: var(--surface-2);
  color: #fff;
}
.me-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.me-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.me-btn.dash {
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.2), rgba(232, 121, 249, 0.18));
  border-color: rgba(0, 243, 255, 0.55);
  color: var(--t1);
  font-weight: 700;
}
.me-btn.primary:hover:not(:disabled) {
  background: var(--accent);
}
.me-btn.ghost {
  background: transparent;
}
.me-btn.sm {
  padding: 3px 8px;
  font-size: 12px;
}
.me-btn.danger:hover {
  background: var(--surface-2);
  border-color: var(--line-strong);
}
.me-detected {
  color: var(--t3);
  font-size: 12px;
}
.me-block {
  background: var(--surface-1);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px 12px;
}
.me-block-head {
  font-size: 13px;
  font-weight: 600;
  color: var(--t2);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.me-empty {
  color: var(--t3);
  font-size: 13px;
  padding: 6px 0;
}
.me-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.me-card {
  background: var(--surface-1);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 8px 10px;
}
.me-card.off {
  opacity: 0.55;
}
.me-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.me-name {
  font-weight: 600;
  color: var(--t1);
  font-size: 14px;
}
.me-badge {
  font-size: 12px;
  padding: 1px 7px;
  border-radius: 9px;
  border: 1px solid var(--line);
  color: var(--t2);
}
.me-badge.model {
  color: var(--c-ok);
  border-color: rgba(52, 199, 123, 0.4);
}
.me-badge.agent {
  color: var(--t2);
  border-color: rgba(59, 130, 246, 0.4);
}
.me-badge.ide {
  color: var(--c-gold);
  border-color: rgba(234, 179, 8, 0.4);
}
.me-badge.src {
  color: var(--accent);
  border-color: rgba(167, 139, 250, 0.35);
}
.me-status {
  font-size: 12px;
  font-weight: 600;
}
.me-status.busy {
  color: var(--c-gold);
}
.me-status.queue {
  color: var(--t2);
}
.me-status.idle {
  color: var(--c-ok);
}
.me-status.offline {
  color: var(--t3);
}
.me-ver {
  color: var(--t3);
  font-size: 12px;
}
.me-spec {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 5px;
}
.me-spec-label {
  color: var(--t3);
  font-size: 12px;
}
.me-chip {
  font-size: 12px;
  background: var(--surface-1);
  border: 1px solid var(--line);
  padding: 0 6px;
  border-radius: 4px;
  color: var(--t2);
}
.me-chip.provider {
  color: var(--c-ok);
  border-color: rgba(52, 199, 123, 0.35);
}
.me-path {
  color: var(--t3);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}
.me-note {
  color: var(--t3);
  font-size: 12px;
  margin-top: 4px;
}
.me-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.me-output {
  margin-top: 6px;
  font-family: ui-monospace, monospace;
  font-size: 12px;
  color: var(--t3);
  background: var(--surface-1);
  border-radius: 4px;
  padding: 4px 6px;
  max-height: 60px;
  overflow: auto;
  white-space: pre-wrap;
}
.me-form {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.me-form input,
.me-form select,
.me-form textarea {
  background: var(--surface-1);
  border: 1px solid var(--line);
  color: var(--t1);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 13px;
}
.me-form input {
  min-width: 180px;
}
.me-form textarea {
  flex: 1;
  min-width: 260px;
  resize: vertical;
  font-family: ui-monospace, monospace;
}
.me-tasks {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.me-task {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.me-task-title {
  flex: 1;
  color: var(--t1);
}
.me-task select {
  background: var(--surface-1);
  border: 1px solid var(--line);
  color: var(--t1);
  border-radius: 5px;
  padding: 3px 6px;
  font-size: 12px;
}
.me-task-status {
  font-size: 12px;
  width: 52px;
  text-align: center;
}
.me-task-status.running {
  color: var(--c-gold);
}
.me-task-status.done {
  color: var(--c-ok);
}
.me-task-status.failed {
  color: var(--c-alert);
}
.me-task-status.pending {
  color: var(--t2);
}
.me-root {
  font-size: 12px;
  color: var(--t3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}
.me-root.warn {
  color: var(--c-gold);
}
.me-merge-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.me-merge-tip {
  color: var(--t3);
  font-size: 12px;
}
.me-merge-tip code,
.me-merge-actions code {
  color: var(--t2);
  font-size: 12px;
}
.me-summary {
  margin-top: 8px;
  background: var(--surface-1);
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
  color: var(--t2);
  white-space: pre-wrap;
  max-height: 160px;
  overflow: auto;
}
.me-log {
  max-height: 180px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.me-log-line {
  font-family: ui-monospace, monospace;
  font-size: 12px;
  color: var(--t3);
}
</style>
