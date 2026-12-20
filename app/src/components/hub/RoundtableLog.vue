<template>
  <div class="rt" :class="{ embedded }">
    <div class="rt-head">
      <div v-if="!embedded" class="rt-title">
        <span class="rt-ico">🗣</span>
        <div>
          <div class="rt-name">圆桌群聊日志</div>
          <div class="rt-sub">多 Agent 辩论的发言、结论与分歧，关进程也不丢（debate.jsonl）</div>
        </div>
      </div>
      <div class="rt-actions">
        <input v-model="query" class="rt-filter" placeholder="筛选角色 / 项目 / 观点" />
        <button
          class="rt-btn"
          type="button"
          :disabled="!filtered.length"
          :title="replayOn ? '停止回放，展示全部记录' : '按会话顺序逐条回放辩论过程'"
          @click="toggleReplay"
        >
          {{ replayOn ? `停止回放 ${replayCount}/${filtered.length}` : "回放" }}
        </button>
        <button class="rt-btn" type="button" :disabled="loading" @click="reload">
          {{ loading ? "读取中…" : "刷新" }}
        </button>
      </div>
    </div>

    <div v-if="err" class="rt-err">{{ err }}</div>

    <div v-if="!loading && !rows.length" class="rt-empty">
      <div class="rt-empty-ico">🪑</div>
      <div class="rt-empty-title">还没有圆桌记录</div>
      <div class="rt-empty-sub">触发一次多 Agent 辩论（审查员 → 主脑重写）后，这里会出现群聊式回放。</div>
    </div>

    <div v-else class="rt-scroll">
      <div v-for="(r, i) in displayed" :key="i" class="rt-row" :class="`src-${r.source}`">
        <div class="rt-avatar">{{ initial(r.speaker) }}</div>
        <div class="rt-bubble">
          <div class="rt-meta">
            <span class="rt-speaker">{{ r.speaker }}</span>
            <span class="rt-tag">{{ sourceLabel(r.source) }}</span>
            <span v-if="r.round" class="rt-round">第 {{ r.round }} 轮</span>
            <span class="rt-time">{{ timeText(r.ts) }}</span>
          </div>
          <div class="rt-view">{{ r.viewpoint }}</div>
          <div class="rt-foot">
            <span class="rt-concl" :class="{ bad: isBad(r.conclusion) }">{{ r.conclusion }}</span>
            <span v-if="r.divergence" class="rt-div">分歧：{{ r.divergence }}</span>
            <span v-if="r.project" class="rt-proj" :title="r.project">{{ shortProject(r.project) }}</span>
          </div>
        </div>
      </div>
      <div v-if="rows.length && !filtered.length" class="rt-empty-sub rt-no-match">
        没有匹配的记录，换个关键词试试。
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { api, errMsg } from "../../api/invoke";
import { ROLE_LABEL } from "../../utils/roundtableReplay";

/** embedded=true：作为「专家/团队办公室」内折叠区的内容渲染，隐藏自身大标题，避免与折叠标题重复 */
defineProps<{ embedded?: boolean }>();

interface RoundRow {
  ts: number;
  source: string;
  speaker: string;
  round: number;
  viewpoint: string;
  conclusion: string;
  divergence: string;
  project: string;
}

const rows = ref<RoundRow[]>([]);
const loading = ref(false);
const query = ref("");
const err = ref("");

// V9.0 日志回放：按会话顺序（后端已按旧→新返回）逐条显现，可停/可重播。
const replayOn = ref(false);
const replayCount = ref(0);
let replayTimer: ReturnType<typeof setInterval> | null = null;

function stopReplayTimer() {
  if (replayTimer != null) {
    clearInterval(replayTimer);
    replayTimer = null;
  }
}

function toggleReplay() {
  if (replayOn.value) {
    replayOn.value = false;
    stopReplayTimer();
    return;
  }
  if (!filtered.value.length) return;
  replayOn.value = true;
  replayCount.value = 0;
  stopReplayTimer();
  replayTimer = setInterval(() => {
    replayCount.value += 1;
    if (replayCount.value >= filtered.value.length) stopReplayTimer();
  }, 450);
}

onUnmounted(stopReplayTimer);

async function reload() {
  loading.value = true;
  err.value = "";
  try {
    const list = await api.debateLogRecent(200);
    rows.value = Array.isArray(list) ? list : [];
    // 刷新后旧回放位置失效：停止回放，展示完整记录
    replayOn.value = false;
    stopReplayTimer();
  } catch (e) {
    err.value = errMsg(e);
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

onMounted(() => void reload());

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return rows.value;
  return rows.value.filter((r) =>
    [r.speaker, r.source, r.viewpoint, r.conclusion, r.divergence, r.project]
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
});

/** 回放中只显示已“播放”的条数；停止时展示全部。 */
const displayed = computed(() =>
  replayOn.value ? filtered.value.slice(0, replayCount.value) : filtered.value,
);

function sourceLabel(s: string) {
  if (s === "reviewer") return "审查员";
  if (s === "main") return "主脑";
  if (s === "verdict") return "裁决";
  // 圆桌角色 slug（pm/architect/coder/qa/healer）：后端落盘 source 存的是 slug，
  // 不映射的话回放面板会直接显示 "architect" 这种英文裸标识。
  const role = ROLE_LABEL[s?.trim().toLowerCase()];
  if (role) return role;
  return s || "发言";
}
function isBad(c: string) {
  return /失败|判负|降级|需重写|拒绝/.test(c || "");
}
function initial(name: string) {
  const t = (name || "?").trim();
  return t.slice(0, 1).toUpperCase();
}
function shortProject(p: string) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/");
}
function timeText(ts: number) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
</script>

<style scoped>
.rt { color: var(--text-main); }
/* 内嵌进折叠区：只保留操作栏，标题由外层折叠头承担 */
.rt.embedded .rt-head { align-items: center; }
.rt.embedded .rt-actions { margin-left: auto; }
.rt-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.rt-title { display: flex; gap: 10px; align-items: center; }
.rt-ico { font-size: 22px; }
.rt-name { font-size: 15px; font-weight: 700; }
.rt-sub { font-size: var(--fs-12); color: var(--text-muted); margin-top: 2px; }
.rt-actions { display: flex; gap: 8px; align-items: center; }
.rt-filter {
  width: 210px; height: 30px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
  font-size: 12px; outline: none;
}
.rt-filter:focus { border-color: var(--accent); }
.rt-btn {
  height: 30px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--border-color);
  background: var(--bg-elevated); color: var(--text-main); font-size: 12px; cursor: pointer;
}
.rt-btn:hover { border-color: var(--accent); }
.rt-btn:disabled { opacity: 0.6; cursor: default; }
.rt-empty { padding: 48px 16px; text-align: center; }
.rt-err {
  margin-top: 10px; padding: 8px 10px; border-radius: 8px; font-size: 12px;
  color: #ff8fa3; background: rgba(255, 92, 122, 0.08); border: 1px solid #6b2740;
}
.rt-empty-ico { font-size: 34px; }
.rt-empty-title { margin-top: 8px; font-size: 14px; font-weight: 600; }
.rt-empty-sub { margin-top: 4px; font-size: 12px; color: var(--text-muted); }
.rt-scroll { margin-top: 14px; max-height: 58vh; overflow: auto; padding-right: 4px; }
.rt-row { display: flex; gap: 10px; margin-bottom: 12px; }
.rt-avatar {
  width: 30px; height: 30px; flex: 0 0 auto; border-radius: 9px;
  display: grid; place-items: center; font-size: 12px; font-weight: 700;
  color: #fff; background: linear-gradient(135deg, #6d7cff, var(--accent));
}
.rt-row.src-main .rt-avatar { background: linear-gradient(135deg, #0ea5e9, #2563eb); }
.rt-row.src-verdict .rt-avatar { background: linear-gradient(135deg, #f59e0b, var(--c-alert)); }
.rt-bubble {
  flex: 1; min-width: 0; padding: 9px 11px; border-radius: 10px;
  background: var(--bg-panel); border: 1px solid var(--border-color);
}
.rt-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rt-speaker { font-size: 12px; font-weight: 700; }
.rt-tag { font-size: var(--fs-12); padding: 1px 5px; border-radius: 4px; background: var(--bg-elevated); color: var(--text-muted); }
.rt-round { font-size: var(--fs-12); color: var(--text-muted); }
.rt-time { margin-left: auto; font-size: var(--fs-12); color: var(--text-muted); font-variant-numeric: tabular-nums; }
.rt-view { margin-top: 5px; font-size: var(--fs-13); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.rt-foot { margin-top: 6px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: var(--fs-12); }
.rt-concl { color: #16a34a; font-weight: 600; }
.rt-concl.bad { color: #d97706; }
.rt-div { color: #d97706; }
.rt-proj { margin-left: auto; color: var(--text-muted); max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-no-match { text-align: center; padding: 12px; }
</style>
