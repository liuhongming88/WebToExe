<script setup lang="ts">
// 办公室（Office）看板，V8.3 P1：人机共用任务中枢。
// 上半：值班员本轮归纳 + 建议单（一键投递）+ 并行资源占用；
// 下半：待办 / 执行中 / 受阻 / 已结 四栏。办公室只记「做什么、谁负责、卡在哪」，
// 真正动手仍回主输入框走既有工具闭环——这里不造第二套执行器。
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useOfficeStore, type Ticket, type TicketPriority } from "../../stores/office";
import { useWatchtowerStore, type Suggestion } from "../../stores/watchtower";
import { useToastStore } from "../../stores/toast";

const office = useOfficeStore();
const tower = useWatchtowerStore();
const toast = useToastStore();

const draft = ref("");
const showAllSuggest = ref(false);
const resolveId = ref(0);
const resolveText = ref("");
const blockId = ref(0);
/** 预设受阻理由：用户点选即提交，避免打字打断节奏 */
const BLOCK_REASONS = ["缺输入", "缺资源", "等拍板", "依赖未就绪"];

const capacities = ref<Record<string, number>>({});
const visibleSuggestions = computed(() =>
  showAllSuggest.value ? tower.open : tower.top,
);
const hiddenSuggestCount = computed(() => Math.max(0, tower.open.length - tower.top.length));

const summary = computed(() => tower.summarize(office.openCount, office.blocked.length));

const PRIO_CLS: Record<TicketPriority, string> = { P0: "p0", P1: "p1", P2: "p2", P3: "p3" };

function fmt(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 建议 → 工单：证据全部落进 why，便于事后追责 */
function fileSuggestion(s: Suggestion) {
  const t = office.file({
    title: s.title,
    why: s.evidence.join("\n"),
    from: "值班",
    to: s.to,
    priority: s.priority,
    resource: s.resource,
    dedupKey: `watch:${s.kind}`,
  });
  if (!t) return;
  tower.markFiled(s.id);
  toast.push(`已投办公室：${t.title} → ${t.to}`, 4000);
}

function fileDraft() {
  const t = office.file({ title: draft.value, from: "用户" });
  if (!t) {
    toast.push("工单标题不能为空", 3000);
    return;
  }
  draft.value = "";
  toast.push(`已投办公室：${t.title}`, 3000);
}

function claim(t: Ticket) {
  office.pickup(t.id, t.to || "@项目经理");
  toast.push(`已认领 #${t.id} → ${t.to || "@项目经理"}`, 3000);
}

function openResolve(t: Ticket) {
  resolveId.value = t.id;
  resolveText.value = "";
  blockId.value = 0;
}

function submitResolve() {
  const t = office.tickets.find((x) => x.id === resolveId.value);
  if (!t) return;
  office.resolve(t.id, resolveText.value.trim() || "已完成");
  resolveId.value = 0;
  resolveText.value = "";
  toast.push(`已结单 #${t.id}`, 3000);
}

function openBlock(t: Ticket) {
  blockId.value = t.id;
  resolveId.value = 0;
}

function submitBlock(reason: string) {
  const t = office.tickets.find((x) => x.id === blockId.value);
  if (!t) return;
  office.block(t.id, reason);
  blockId.value = 0;
  toast.push(`#${t.id} 已标记受阻：${reason}`, 3000);
}

onMounted(async () => {
  tower.start();
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}agent_registry.json`);
    if (!res.ok) return;
    const data = await res.json();
    const r = data?.resources ?? {};
    const map: Record<string, number> = {};
    for (const [id, v] of Object.entries(r) as [string, any][]) map[id] = Number(v?.capacity ?? 0);
    capacities.value = map;
  } catch {
    // 容量读不到只是不显示分母，不影响看板
  }
});

onUnmounted(() => {
  tower.stop();
});
</script>

<template>
  <div class="office">
    <!-- 值班员：只归纳、只建议，不执行 -->
    <div class="watch card">
      <div class="watch-head">
        <span class="dot" :class="tower.hasBlocking ? 'red' : 'green'"></span>
        <h3>值班员 · 平台体征</h3>
        <span class="watch-tag">只读信号 · 只有建议权</span>
        <span class="spacer"></span>
        <span class="watch-mini">{{ tower.running ? "巡检中" : "已停止" }} · {{ fmt(tower.lastSweepAt) }}</span>
      </div>
      <p class="watch-sub">{{ summary }}</p>

      <div v-if="tower.top.length" class="suggests">
        <div v-for="s in visibleSuggestions" :key="s.id" class="suggest" :class="PRIO_CLS[s.priority]">
          <div class="suggest-row">
            <span class="prio" :class="PRIO_CLS[s.priority]">{{ s.priority }}</span>
            <strong>{{ s.title }}</strong>
            <em v-if="s.count > 1">×{{ s.count }}</em>
            <span class="arrow">→ {{ s.to }}</span>
            <span class="spacer"></span>
            <button class="btn primary" @click="fileSuggestion(s)">投办公室</button>
            <button class="btn ghost" @click="tower.dismiss(s.id)">忽略</button>
          </div>
          <p class="evidence">{{ s.evidence[0] }}</p>
        </div>
        <button v-if="hiddenSuggestCount" class="more" @click="showAllSuggest = !showAllSuggest">
          {{ showAllSuggest ? "收起" : `还有 ${hiddenSuggestCount} 条建议` }}
        </button>
      </div>
      <p v-else class="watch-empty">当前没有需要归纳的异常信号。值班员只盯平台体征，不盯网页。</p>
    </div>

    <!-- 资源占用：并行不是无限的 -->
    <div class="usage">
      <span class="usage-label">并行资源</span>
      <span v-for="(n, id) in office.usage" :key="id" class="chip" :class="{ busy: n > 0 }">
        {{ id }} <b>{{ n }}</b><i v-if="capacities[id] > 0">/{{ capacities[id] }}</i><i v-else>· 按额度</i>
      </span>
      <span class="spacer"></span>
      <input v-model="draft" class="draft" placeholder="直接写一句需求投进办公室（如：修大屏白屏）" @keyup.enter="fileDraft" />
      <button class="btn primary" @click="fileDraft">投递</button>
    </div>

    <!-- 四栏看板 -->
    <div class="board">
      <div v-for="col in office.columns" :key="col.id" class="col">
        <div class="col-head">
          <span class="col-title">{{ col.title }}</span>
          <span class="col-count">{{ col.items.length }}</span>
          <span class="spacer"></span>
          <span class="col-hint">{{ col.hint }}</span>
        </div>

        <div v-for="t in col.items" :key="t.id" class="ticket" :class="PRIO_CLS[t.priority]">
          <div class="ticket-top">
            <span class="prio" :class="PRIO_CLS[t.priority]">{{ t.priority }}</span>
            <strong class="ticket-title">{{ t.title }}</strong>
            <span class="ticket-id">#{{ t.id }}</span>
          </div>
          <div class="ticket-meta">
            <span>{{ t.from }} → {{ t.to || "待认领" }}</span>
            <span v-if="t.resource" class="res">{{ t.resource }}</span>
            <span class="spacer"></span>
            <span class="time">{{ fmt(t.updatedAt) }}</span>
          </div>
          <p v-if="t.why" class="ticket-why">{{ t.why.split("\n")[0] }}</p>

          <div class="ticket-acts">
            <template v-if="t.stage === 'inbox'">
              <button class="btn primary" @click="claim(t)">认领</button>
              <button class="btn ghost" @click="openBlock(t)">受阻</button>
            </template>
            <template v-else-if="t.stage === 'doing'">
              <button class="btn primary" @click="openResolve(t)">结单</button>
              <button class="btn ghost" @click="openBlock(t)">受阻</button>
            </template>
            <template v-else-if="t.stage === 'blocked'">
              <button class="btn" @click="office.unblock(t.id)">解除受阻</button>
              <button class="btn ghost" @click="openResolve(t)">结单</button>
            </template>
            <template v-else>
              <button class="btn ghost" @click="office.reopen(t.id)">重开</button>
              <button class="btn ghost" @click="office.remove(t.id)">删除</button>
            </template>
            <span class="spacer"></span>
            <span class="lastlog">{{ t.logs[t.logs.length - 1]?.text }}</span>
          </div>

          <div v-if="resolveId === t.id" class="inline-form">
            <input v-model="resolveText" placeholder="结单结果（改了哪个文件 / 验证到什么程度）" @keyup.enter="submitResolve" />
            <button class="btn primary" @click="submitResolve">确认结单</button>
          </div>
          <div v-if="blockId === t.id" class="inline-form">
            <span class="inline-label">卡在哪：</span>
            <button v-for="r in BLOCK_REASONS" :key="r" class="btn ghost" @click="submitBlock(r)">{{ r }}</button>
          </div>
        </div>

        <div v-if="!col.items.length" class="col-empty">空</div>
      </div>
    </div>

    <p class="office-foot">
      P1 口径：办公室是工单台账，不自动执行。认领后请在主输入框按「@责任人 + 工单内容」派活；
      自动派单与资源锁在 P2 接 scheduler 后开启。值班员只读平台日志，不监控外部网页。
    </p>
  </div>
</template>

<style scoped>
.office {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 2px 20px;
  color: #e6e8f0;
  font-size: 13px;
}
.card {
  background: #1a1d2a;
  border: 1px solid #2a2f45;
  border-radius: 12px;
  padding: 12px 14px;
}
.watch-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.watch-head h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.dot.green { background: #34d399; box-shadow: 0 0 8px #34d399; }
.dot.red { background: #f87171; box-shadow: 0 0 8px #f87171; }
.watch-tag {
  font-size: 11px;
  color: #8b93b0;
  border: 1px solid #2a2f45;
  border-radius: 8px;
  padding: 1px 6px;
}
.watch-mini { font-size: 11px; color: #6b7290; }
.watch-sub {
  margin: 8px 0 0;
  color: #a9b0c8;
  line-height: 1.6;
}
.watch-empty {
  margin: 8px 0 0;
  color: #6b7290;
  font-size: 12px;
}
.suggests {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}
.suggest {
  border: 1px solid #2a2f45;
  border-left-width: 3px;
  border-radius: 8px;
  padding: 8px 10px;
  background: #151824;
}
.suggest.p0 { border-left-color: #f87171; }
.suggest.p1 { border-left-color: #fbbf24; }
.suggest.p2 { border-left-color: #60a5fa; }
.suggest.p3 { border-left-color: #94a3b8; }
.suggest-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.suggest-row em { color: #fbbf24; font-style: normal; font-size: 11px; }
.arrow { color: #8b93b0; font-size: 12px; }
.evidence {
  margin: 6px 0 0;
  color: #6b7290;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.more {
  align-self: flex-start;
  background: none;
  border: none;
  color: #8b93b0;
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}
.prio {
  font-size: 10px;
  font-weight: 700;
  border-radius: 4px;
  padding: 1px 5px;
  color: #0b0d12;
}
.prio.p0 { background: #f87171; }
.prio.p1 { background: #fbbf24; }
.prio.p2 { background: #60a5fa; }
.prio.p3 { background: #cbd5e1; }
.spacer { flex: 1; }
.usage {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.usage-label { color: #8b93b0; font-size: 12px; }
.chip {
  font-size: 11px;
  color: #a9b0c8;
  background: #1a1d2a;
  border: 1px solid #2a2f45;
  border-radius: 8px;
  padding: 2px 8px;
}
.chip.busy { border-color: #7c5cfc; color: #cfc4ff; }
.chip i { color: #6b7290; font-style: normal; }
.draft {
  flex: 1;
  min-width: 240px;
  background: #151824;
  border: 1px solid #2a2f45;
  border-radius: 8px;
  color: #e6e8f0;
  padding: 5px 10px;
  font-size: 12px;
  outline: none;
}
.draft:focus { border-color: #7c5cfc; }
.btn {
  background: #232840;
  border: 1px solid #2f3654;
  color: #cfd6ee;
  border-radius: 7px;
  padding: 3px 10px;
  font-size: 12px;
  cursor: pointer;
}
.btn:hover { border-color: #7c5cfc; color: #fff; }
.btn.primary { background: #3b2f7a; border-color: #5b46c4; color: #ede9ff; }
.btn.ghost { background: transparent; }
.board {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  align-items: start;
}
.col {
  background: #151824;
  border: 1px solid #2a2f45;
  border-radius: 12px;
  padding: 10px;
  min-height: 180px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.col-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.col-title { font-weight: 700; font-size: 13px; }
.col-count {
  font-size: 11px;
  color: #cfc4ff;
  background: #2a2350;
  border-radius: 8px;
  padding: 0 6px;
}
.col-hint { font-size: 11px; color: #6b7290; }
.ticket {
  background: #1a1d2a;
  border: 1px solid #2a2f45;
  border-left-width: 3px;
  border-radius: 10px;
  padding: 8px 10px;
}
.ticket.p0 { border-left-color: #f87171; }
.ticket.p1 { border-left-color: #fbbf24; }
.ticket.p2 { border-left-color: #60a5fa; }
.ticket.p3 { border-left-color: #94a3b8; }
.ticket-top { display: flex; align-items: center; gap: 6px; }
.ticket-title { font-size: 13px; flex: 1; word-break: break-all; }
.ticket-id { font-size: 10px; color: #6b7290; }
.ticket-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 5px;
  font-size: 11px;
  color: #8b93b0;
}
.res { color: #cfc4ff; }
.time { color: #6b7290; }
.ticket-why {
  margin: 5px 0 0;
  font-size: 11px;
  color: #6b7290;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ticket-acts {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.lastlog {
  font-size: 10px;
  color: #565d7a;
  max-width: 46%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.inline-form {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  flex-wrap: wrap;
}
.inline-form input {
  flex: 1;
  min-width: 120px;
  background: #10121b;
  border: 1px solid #2f3654;
  border-radius: 6px;
  color: #e6e8f0;
  font-size: 11px;
  padding: 4px 8px;
  outline: none;
}
.inline-label { font-size: 11px; color: #8b93b0; }
.col-empty {
  color: #4c5270;
  font-size: 11px;
  text-align: center;
  padding: 12px 0;
}
.office-foot {
  margin: 4px 0 0;
  font-size: 11px;
  color: #6b7290;
  line-height: 1.7;
}
</style>
