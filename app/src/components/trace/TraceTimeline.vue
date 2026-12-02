<template>
  <div class="trace" :class="{ collapsed }">
    <!-- 面板头：标题 + 清空/折叠 -->
    <div class="trace-head" @click="collapsed = !collapsed">
      <span class="trace-title">🧠 AI 思考轨迹</span>
      <span v-if="steps.length" class="trace-count">{{ steps.length }}</span>
      <span class="trace-actions">
        <button
          v-if="steps.length"
          class="trace-btn"
          title="清空轨迹"
          @click.stop="clearSteps"
        >
          🧹
        </button>
        <span class="trace-chevron">{{ collapsed ? "▸" : "▾" }}</span>
      </span>
    </div>

    <!-- 垂直时间线：执行中(转圈) / 成功(绿勾) / 失败(红叉) -->
    <div v-if="!collapsed" class="trace-body">
      <!-- 空态区分两态：未收到任何事件 →「等待」；收到但字段不合法 →「轨迹数据异常」+ 控制台 warn，
           否则后端联调时会把后者误判成「没接通」。 -->
      <div v-if="!steps.length && traceError" class="trace-empty error">⚠️ 轨迹数据异常</div>
      <div v-else-if="!steps.length" class="trace-empty">等待 AI 轨迹…</div>
      <div
        v-for="(s, i) in steps"
        :key="s.key"
        class="trace-step"
      >
        <div class="trace-rail">
          <span class="trace-node" :class="s.status">
            <span v-if="s.status === 'running'" class="spinner"></span>
            <span v-else-if="s.status === 'success'">✓</span>
            <span v-else-if="s.status === 'failed'">✗</span>
            <span v-else class="dot"></span>
          </span>
          <span v-if="i < steps.length - 1" class="trace-line"></span>
        </div>
        <div class="trace-card" :class="s.status">
          <div class="trace-card-top">
            <span class="trace-action">{{ s.icon }} {{ s.action }}</span>
            <span v-if="s.status === 'running'" class="trace-ms">执行中…</span>
            <span v-else-if="s.status === 'success' && s.durationMs != null" class="trace-ms ok">
              ⏳ 耗时 {{ s.durationMs }}ms
            </span>
            <span v-else-if="s.status === 'failed'" class="trace-ms err">失败</span>
          </div>
          <div v-if="s.error" class="trace-error" :title="s.error">{{ s.error }}</div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// 🧠 AI 思考轨迹：监听后端 plugin://trace 事件，渲染极简垂直时间线步骤卡片。
// 纯展示组件——事件监听在组件生命周期内注册/注销，不改动任何底层逻辑。
import { onMounted, onUnmounted, ref } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** plugin://trace 事件负载：后端每个工具/步骤打点一次；带 stepId 的更新既有步骤 */
interface TraceStepPayload {
  /** 步骤唯一 id：相同 id 的后续事件更新该步骤（running→success/failed） */
  stepId?: string;
  /** 动作描述，如「读取 src/main.cpp」「编译项目」 */
  action: string;
  /** 附加图标（默认按状态给 ✅/❌/⏳，可选覆盖） */
  icon?: string;
  /** running / success / failed，缺省 running */
  status?: "running" | "success" | "failed";
  /** 成功时的耗时（毫秒） */
  durationMs?: number;
  /** 失败原因 */
  error?: string;
  /** 插件 id（用于展示来源） */
  pluginId?: string;
}

interface StepView {
  key: string;
  stepId?: string;
  action: string;
  icon: string;
  status: "running" | "success" | "failed";
  durationMs?: number;
  error?: string;
  pluginId?: string;
}

const collapsed = ref(false);
const steps = ref<StepView[]>([]);
/** 「收到事件但字段不合法」的异常态：与「零事件（等待）」区分，避免后端联调误判没接通 */
const traceError = ref("");
let unlisten: UnlistenFn | undefined;
let cancelled = false;
let seq = 0;

/** trace 事件合法性：action 或 stepId 至少有一个；status 若存在必须 ∈ running/success/failed */
function isValidTrace(p: TraceStepPayload): boolean {
  const hasContent =
    (typeof p.action === "string" && p.action.length > 0) || typeof p.stepId === "string";
  const statusOk =
    p.status === undefined ||
    p.status === "running" ||
    p.status === "success" ||
    p.status === "failed";
  return hasContent && statusOk;
}

/** 归一化一条事件：带 stepId 则更新既有步骤，否则追加。字段不合法 → 置 traceError + warn，不污染轨迹 */
function onTrace(payload: TraceStepPayload | string) {
  // 区分「未收到任何事件（等待）」与「收到但字段不合法（轨迹数据异常）」：
  // 后者必须显式标记 + console.warn，否则后端联调时会被误判成「没接通」。
  let p: TraceStepPayload;
  if (typeof payload === "string") {
    p = { action: payload };
  } else if (payload && typeof payload === "object") {
    p = payload;
  } else {
    // 事件存在但无内容（null / undefined）
    traceError.value = "轨迹数据异常（收到空事件）";
    console.warn("[TraceTimeline] 收到空的 plugin://trace 事件", payload);
    return;
  }
  if (!isValidTrace(p)) {
    traceError.value = "轨迹数据异常（字段不合法）";
    console.warn("[TraceTimeline] 非法 plugin://trace 事件", p);
    return;
  }
  traceError.value = ""; // 合法事件：清除异常态，回到正常轨迹
  const status = p.status ?? "running";
  const key = p.stepId ? `s_${p.stepId}` : `t_${++seq}_${Date.now().toString(36)}`;

  const existing = p.stepId ? steps.value.find((s) => s.stepId === p.stepId) : undefined;
  if (existing) {
    existing.status = status;
    if (p.durationMs != null) existing.durationMs = p.durationMs;
    if (p.error) existing.error = p.error;
    if (p.icon) existing.icon = p.icon;
    return;
  }

  steps.value.push({
    key,
    stepId: p.stepId,
    action: p.action,
    icon: p.icon ?? (status === "success" ? "✅" : status === "failed" ? "❌" : "⏳"),
    status,
    durationMs: p.durationMs,
    error: p.error,
    pluginId: p.pluginId,
  });
  // 限制条数：防无限增长，保留最新 100 条
  if (steps.value.length > 100) steps.value.splice(0, steps.value.length - 100);
}

function clearSteps() {
  steps.value = [];
}

onMounted(async () => {
  const fn = await listen<TraceStepPayload>("plugin://trace", (event) => {
    onTrace(event.payload);
  });
  // 竞态防护：await 期间组件已卸载（HMR / 快速切换）→ 立即注销，避免泄漏或重复注册导致同一事件渲染两次
  if (cancelled) fn();
  else unlisten = fn;
});
onUnmounted(() => {
  cancelled = true;
  unlisten?.();
  unlisten = undefined;
});
</script>

<style scoped>
.trace {
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-base);
  max-height: 42%;
  display: flex; flex-direction: column;
}
.trace-head {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 8px;
  padding: 6px 12px; cursor: pointer; user-select: none;
}
.trace-title { font-size: 12px; font-weight: 700; color: var(--text-main); }
.trace-count {
  font-size: var(--fs-12); font-weight: 600; line-height: 1;
  padding: 2px 7px; border-radius: 999px;
  color: var(--accent); background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.trace-actions { margin-left: auto; display: flex; align-items: center; gap: 4px; }
.trace-btn {
  border: none; background: transparent; cursor: pointer;
  font-size: 13px; line-height: 1; padding: 2px 4px; border-radius: 4px;
  opacity: 0.75;
}
.trace-btn:hover { background: var(--bg-panel); opacity: 1; }
.trace-chevron { font-size: var(--fs-12); color: var(--text-muted); }

.trace-body {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 2px 12px 10px;
}
.trace-empty { padding: 10px 4px; font-size: 12px; color: var(--text-muted); }
/* 「收到但字段不合法」：与「等待」视觉区分，红色加粗 */
.trace-empty.error { color: #ff8f8f; font-weight: 600; }
:global(:root[data-theme="light"] .trace-empty.error) { color: #c0392b; }

/* 垂直时间线：左侧竖线 + 节点，卡片极简 */
.trace-step { display: flex; gap: 8px; }
.trace-rail {
  width: 16px; flex-shrink: 0;
  display: flex; flex-direction: column; align-items: center;
}
.trace-node {
  width: 16px; height: 16px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-12); font-weight: 700; flex-shrink: 0;
  border: 1px solid var(--border-color); background: var(--bg-elevated);
}
.trace-node.success { color: #2ecc71; border-color: rgba(46, 204, 113, 0.6); background: rgba(46, 204, 113, 0.12); }
.trace-node.failed { color: #ff5c5c; border-color: rgba(255, 92, 92, 0.6); background: rgba(255, 92, 92, 0.12); }
.trace-node .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); }
/* 执行中转圈 */
.trace-node .spinner {
  width: 10px; height: 10px; border-radius: 50%;
  border: 2px solid var(--accent);
  border-top-color: transparent;
  animation: trace-spin 0.8s linear infinite;
}
@keyframes trace-spin { to { transform: rotate(360deg); } }
.trace-line {
  flex: 1; width: 2px; min-height: 10px;
  background: var(--border-color); margin: 2px 0;
}

.trace-card {
  flex: 1; min-width: 0;
  margin: 0 0 8px; padding: 7px 10px;
  border-radius: 8px; background: var(--bg-elevated);
  border: 1px solid var(--border-color);
}
.trace-card-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.trace-action {
  flex: 1; min-width: 0; font-size: 12px; color: var(--text-main);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.trace-ms { flex-shrink: 0; font-size: var(--fs-12); color: var(--text-muted); }
.trace-ms.ok { color: #2ecc71; }
.trace-ms.err { color: #ff5c5c; font-weight: 700; }
.trace-error {
  margin-top: 4px; font-size: var(--fs-12); line-height: 1.5; color: #ff8f8f;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
/* 浅色主题：错误字压深保证可读 */
:global(:root[data-theme="light"] .trace-error) { color: #c0392b; }
:global(:root[data-theme="light"] .trace-ms.err) { color: #c0392b; }
</style>
