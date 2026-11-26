<script setup lang="ts">
// 虚拟办公室 · 运营指挥中心（HUD 数据大屏）。
// V8.5 升级：从「手动工单台账」升级为「公司实时运转驾驶舱」——
//   上半：组织架构实时状态灯 + 主流水线/协作室任务流 + 顶部运营指标 + 主题色切换；
//   下半：值班员信号 + 四栏工单台账（保留，人机共用、留痕可追溯）。
// 视觉跟随全局主题色 var(--accent)，切换器只在本页生效（调用 theme.setAccent）。
// 数据全部来自 officeLive 聚合层，不造第二套执行器；完成度只用真实来源，不编百分比。
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useOfficeStore, type Ticket, type TicketPriority } from "../../stores/office";
import { useWatchtowerStore, type Suggestion } from "../../stores/watchtower";
import { useToastStore } from "../../stores/toast";
import { useOfficeLiveStore } from "../../stores/officeLive";
import { useEmployeeStore } from "../../stores/employee";
import { useThemeStore, ACCENT_PRESETS } from "../../stores/theme";

/** 合并进「专家/团队办公室」时置 true：组织架构只保留下方完整名册，看板不再重复列状态灯 */
defineProps<{ hideOrg?: boolean }>();

const office = useOfficeStore();
const tower = useWatchtowerStore();
const toast = useToastStore();
const live = useOfficeLiveStore();
const employee = useEmployeeStore();
const theme = useThemeStore();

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

const STATE_LABEL: Record<string, string> = {
  running: "执行中",
  queued: "等待上游",
  done: "已交付",
  failed: "失败",
  blocked: "受阻",
  canceled: "已取消",
  idle: "待命",
};

/** 运转状态：主流水线或协作室任一在跑都算「运转中」 */
const running = computed(() => live.devBusy || live.collabRunning);

/** 组织架构卡片：只展示核心 L0 主脑 + L1 职能部门（主脑排第一） */
const coreWorkers = computed(() =>
  live.workers
    .filter((w) => w.layer === "L0" || w.layer === "L1")
    .slice()
    .sort((a, b) => (a.layer === b.layer ? a.name.localeCompare(b.name) : a.layer === "L0" ? -1 : 1)),
);

/** 人像图标：L0 主脑戴冠，L1 部门白领 */
function layerIcon(layer: string): string {
  return layer === "L0" ? "👑" : "🧑‍💼";
}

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
  if (!employee.loaded) await employee.loadEmployees();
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
  <div class="office-hud">
    <!-- 顶栏：标题 + 运转状态 + 主题色切换 -->
    <header class="hud-header">
      <div class="hud-title">
        <span class="hud-logo" aria-hidden="true">🏢</span>
        <h2>虚拟办公室 · 运营指挥中心</h2>
        <span class="hud-state" :class="{ on: running }">
          <i></i>{{ running ? "运转中" : "待命" }}
        </span>
      </div>
      <div class="accent-picker" title="切换扩展中心主题色（全局强调色）">
        <span class="accent-label">主题色</span>
        <button
          v-for="p in ACCENT_PRESETS"
          :key="p.key"
          type="button"
          class="accent-dot"
          :class="{ active: theme.accent === p.key }"
          :style="{ background: p.accent }"
          :title="p.label"
          @click="theme.setAccent(p.key)"
        ></button>
      </div>
    </header>

    <!-- 顶部运营指标带 -->
    <section class="hud-metrics">
      <div class="metric"><b>{{ live.metrics.headcount }}</b><span>在册编制</span></div>
      <div class="metric busy"><b>{{ live.metrics.busy }}</b><span>实时忙碌</span></div>
      <div class="metric"><b>{{ live.metrics.queued }}</b><span>等待上游</span></div>
      <div class="metric"><b>{{ live.metrics.queueLen }}</b><span>主队列排队</span></div>
      <div class="metric"><b>{{ live.metrics.openTickets }}</b><span>在办工单</span></div>
      <div class="metric done"><b>{{ live.metrics.done }}</b><span>已交付</span></div>
    </section>

    <!-- 主体：上下单列（组织架构折叠在上 + 实时任务流在下） -->
    <div class="hud-body">
      <!-- 组织架构：核心 L0 主脑 + L1 部门，正方形卡片一行 10 个（可折叠） -->
      <details v-if="!hideOrg" class="hud-panel org" open>
        <summary class="fold-head">
          <span class="fold-ico" aria-hidden="true">🏛</span>
          <span class="fold-title">组织架构 · 实时状态</span>
          <span class="fold-badge">{{ coreWorkers.length }} 名核心</span>
          <span class="fold-tip">主脑领衔 · 右上角状态灯</span>
          <span class="fold-spacer"></span>
          <span class="fold-caret"></span>
        </summary>
        <div class="org-grid">
          <div
            v-for="w in coreWorkers"
            :key="w.id"
            class="org-card"
            :class="w.state"
            :title="`${w.name} · ${w.role}`"
          >
            <span class="org-lamp" :class="w.state"></span>
            <div class="org-avatar" aria-hidden="true">{{ layerIcon(w.layer) }}</div>
            <div class="org-post">{{ w.name }}</div>
            <div class="org-duty">{{ w.role }}</div>
          </div>
        </div>
      </details>

      <!-- 实时任务流（可折叠） -->
      <details class="hud-panel flow" open>
        <summary class="fold-head">
          <span class="fold-ico" aria-hidden="true">🌊</span>
          <span class="fold-title">实时任务流</span>
          <span class="fold-badge">{{ live.activeTask ? "执行中" : "空闲" }}</span>
          <span class="fold-tip">主流水线串行 · 协作室只读并行</span>
          <span class="fold-spacer"></span>
          <span class="fold-caret"></span>
        </summary>

        <div class="flow-block">
          <div class="flow-label">主流水线（串行执行）</div>
          <div v-if="live.activeTask" class="flow-card main">
            <div class="flow-title">{{ live.activeTask.prompt }}</div>
            <div v-if="live.mainProgress" class="flow-progress">
              <i :style="{ width: `${(live.mainProgress.done / live.mainProgress.total) * 100}%` }"></i>
              <span>{{ live.mainProgress.done }}/{{ live.mainProgress.total }}</span>
            </div>
            <div v-else class="flow-running">执行中…</div>
          </div>
          <div v-else class="flow-empty">主流水线空闲</div>
        </div>

        <div class="flow-block">
          <div class="flow-label">专家协作室（只读并行）</div>
          <div v-for="c in live.liveCollabs" :key="c.id" class="flow-card collab">
            <div class="flow-title">{{ c.goal }}</div>
            <div class="flow-progress">
              <i :style="{ width: `${c.total ? (c.doneCount / c.total) * 100 : 0}%` }"></i>
              <span>{{ c.doneCount }}/{{ c.total }}</span>
            </div>
            <div class="flow-sub">{{ c.running }} 位协作中 · {{ c.total - c.doneCount }} 个节点待收敛</div>
          </div>
          <div v-if="!live.liveCollabs.length" class="flow-empty">暂无协作进行中</div>
        </div>

        <div class="flow-block">
          <div class="flow-label">排队中（{{ live.pending.length }}）</div>
          <div v-for="t in live.pending" :key="t.id" class="flow-card queued">
            <div class="flow-title">{{ t.prompt }}</div>
          </div>
          <div v-if="!live.pending.length" class="flow-empty">队列为空</div>
        </div>
      </details>
    </div>

    <!-- 值班员信号（可折叠：只归纳、只建议，不执行） -->
    <details class="hud-panel watch" open>
      <summary class="watch-head">
        <span class="dot" :class="tower.hasBlocking ? 'red' : 'green'"></span>
        <h3>值班员 · 平台体征</h3>
        <span class="watch-tag">只读信号 · 只有建议权</span>
        <span class="spacer"></span>
        <span class="watch-mini">{{ tower.running ? "巡检中" : "已停止" }} · {{ fmt(tower.lastSweepAt) }}</span>
        <span class="fold-caret"></span>
      </summary>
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
    </details>

    <!-- 资源占用 + 投递（保留） -->
    <div class="usage">
      <span class="usage-label">并行资源</span>
      <span v-for="(n, id) in office.usage" :key="id" class="chip" :class="{ busy: n > 0 }">
        {{ id }} <b>{{ n }}</b><i v-if="capacities[id] > 0">/{{ capacities[id] }}</i><i v-else>· 按额度</i>
      </span>
      <span class="spacer"></span>
      <input v-model="draft" class="draft" placeholder="直接写一句需求投进办公室（如：修大屏白屏）" @keyup.enter="fileDraft" />
      <button class="btn primary" @click="fileDraft">投递</button>
    </div>

    <!-- 四栏工单台账（默认收起；展开后每栏独立滚动，不再一眼看不到头） -->
    <details class="hud-panel ledger">
      <summary class="fold-head">
        <span class="fold-ico" aria-hidden="true">📋</span>
        <span class="fold-title">工单台账 · 人机共用</span>
        <span class="fold-badge">待办 {{ office.inbox.length }}</span>
        <span class="fold-badge">执行中 {{ office.doing.length }}</span>
        <span class="fold-badge">受阻 {{ office.blocked.length }}</span>
        <span class="fold-badge">已结 {{ office.done.length }}</span>
        <span class="fold-spacer"></span>
        <span class="fold-tip">点开认领 / 结单 · 每栏独立滚动</span>
        <span class="fold-caret"></span>
      </summary>
      <div class="board">
        <div v-for="col in office.columns" :key="col.id" class="col">
          <div class="col-head">
            <span class="col-title">{{ col.title }}</span>
            <span class="col-count">{{ col.items.length }}</span>
            <span class="spacer"></span>
            <span class="col-hint">{{ col.hint }}</span>
          </div>

          <div class="col-list">
          <div v-for="t in col.items" :key="t.id" class="ticket" :class="[PRIO_CLS[t.priority], { compact: col.id === 'done' }]">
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
      </div>
    </details>

    <p class="office-foot">
      驾驶舱口径：状态灯与完成度来自真实执行链路（主流水线串行 + 协作室只读并行），不画假忙碌；
      工单认领后请在主输入框按「@责任人 + 工单内容」派活。值班员只读平台日志，不监控外部网页。
    </p>
  </div>
</template>

<style scoped>
.office-hud {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 2px 20px;
  color: #e6e8f0;
  font-size: 13px;
  /* 深色底 + 细微网格线，HUD 数据大屏质感 */
  background:
    linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.02) 1px, transparent 1px),
    radial-gradient(circle at 50% 0%, color-mix(in srgb, var(--accent) 8%, transparent), transparent 55%);
  background-size: 24px 24px, 24px 24px, 100% 100%;
  border-radius: 14px;
}
.hud-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.hud-title {
  display: flex;
  align-items: center;
  gap: 10px;
}
.hud-logo {
  font-size: 22px;
  filter: drop-shadow(0 0 8px color-mix(in srgb, var(--accent) 60%, transparent));
}
.hud-title h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 800;
  letter-spacing: 0.5px;
  background: linear-gradient(90deg, #fff, color-mix(in srgb, var(--accent) 70%, #fff));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.hud-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-12);
  color: #8b93b0;
  border: 1px solid #2a2f45;
  border-radius: 999px;
  padding: 2px 10px;
}
.hud-state i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--t3);
}
.hud-state.on {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.hud-state.on i {
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
  animation: hud-blink 1.4s ease-in-out infinite;
}
@keyframes hud-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.accent-picker {
  display: flex;
  align-items: center;
  gap: 7px;
}
.accent-label {
  font-size: var(--fs-12);
  color: #8b93b0;
}
.accent-dot {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 2px solid transparent;
  cursor: pointer;
  padding: 0;
  transition: transform 0.12s, border-color 0.12s;
}
.accent-dot:hover {
  transform: scale(1.15);
}
.accent-dot.active {
  border-color: #fff;
  box-shadow: 0 0 10px currentColor;
}
.hud-metrics {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px;
}
.metric {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 10px 8px;
  border: 1px solid color-mix(in srgb, var(--accent) 22%, #2a2f45);
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 5%, #141824);
}
.metric b {
  font-size: 22px;
  font-weight: 800;
  color: #e6e8f0;
  font-variant-numeric: tabular-nums;
}
.metric span {
  font-size: var(--fs-12);
  color: #8b93b0;
}
.metric.busy b {
  color: var(--accent);
  text-shadow: 0 0 12px color-mix(in srgb, var(--accent) 70%, transparent);
}
.metric.done b {
  color: #34d399;
}
.hud-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
@media (max-width: 980px) {
  .hud-metrics {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
.hud-panel {
  border: 1px solid color-mix(in srgb, var(--accent) 28%, #2a2f45);
  border-radius: 12px;
  background: color-mix(in srgb, var(--accent) 4%, #12151f);
  padding: 12px 14px;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.2), 0 6px 24px rgba(0, 0, 0, 0.35);
}
.org-grid {
  display: grid;
  grid-template-columns: repeat(10, minmax(0, 1fr));
  gap: 8px;
  margin-top: 10px;
}
.org-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  aspect-ratio: 1;
  min-width: 0;
  padding: 8px 6px;
  border: 1px solid #2a2f45;
  border-radius: 10px;
  background: rgba(17, 20, 30, 0.72);
  text-align: center;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.org-card.running {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  box-shadow: 0 0 10px color-mix(in srgb, var(--accent) 18%, transparent);
}
.org-card.done {
  border-color: rgba(52, 211, 153, 0.4);
}
.org-card.failed,
.org-card.canceled {
  border-color: rgba(248, 113, 113, 0.45);
}
.org-card.blocked {
  border-color: rgba(251, 146, 60, 0.5);
}
.org-card.queued {
  border-color: rgba(251, 191, 36, 0.4);
}
.org-lamp {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--t3);
}
.org-lamp.running {
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
  animation: hud-blink 1.4s ease-in-out infinite;
}
.org-lamp.done {
  background: #34d399;
  box-shadow: 0 0 6px rgba(52, 211, 153, 0.55);
}
.org-lamp.failed,
.org-lamp.canceled {
  background: var(--c-alert);
}
.org-lamp.blocked {
  background: #fb923c;
}
.org-lamp.queued {
  background: #fbbf24;
}
.org-avatar {
  font-size: 28px;
  line-height: 1;
  filter: drop-shadow(0 0 6px color-mix(in srgb, var(--accent) 35%, transparent));
}
.org-post {
  font-size: var(--fs-12);
  font-weight: 700;
  color: #e6e8f0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.org-duty {
  font-size: var(--fs-12);
  color: #6b7290;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-all;
}
@media (max-width: 980px) {
  .org-grid {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
.flow {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.flow-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.flow-label {
  font-size: var(--fs-12);
  color: #8b93b0;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.flow-card {
  padding: 9px 11px;
  border: 1px solid #2a2f45;
  border-radius: 9px;
  background: rgba(17, 20, 30, 0.72);
}
.flow-card.main {
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
}
.flow-card.collab {
  border-color: rgba(96, 165, 250, 0.35);
}
.flow-card.queued {
  border-color: rgba(245, 158, 11, 0.3);
}
.flow-title {
  font-size: 12px;
  color: var(--t2);
  line-height: 1.5;
  word-break: break-all;
}
.flow-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 7px;
}
.flow-progress i {
  flex: 1;
  height: 4px;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--accent), var(--accent));
  box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 55%, transparent);
  transition: width 0.25s ease;
}
.flow-progress span {
  font-size: var(--fs-12);
  color: #cfc4ff;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.flow-running {
  margin-top: 7px;
  font-size: var(--fs-12);
  color: var(--accent);
}
.flow-sub {
  margin-top: 6px;
  font-size: var(--fs-12);
  color: #6b7290;
}
.flow-empty {
  font-size: var(--fs-12);
  color: #565d7a;
  padding: 4px 2px;
}
.watch-head {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  list-style: none;
}
.watch-head::-webkit-details-marker {
  display: none;
}
.watch-head h3 {
  margin: 0;
  font-size: var(--fs-13);
  font-weight: 700;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.dot.green { background: #34d399; box-shadow: 0 0 8px #34d399; }
.dot.red { background: var(--c-alert); box-shadow: 0 0 8px var(--c-alert); }
.watch-tag {
  font-size: var(--fs-12);
  color: #8b93b0;
  border: 1px solid #2a2f45;
  border-radius: 8px;
  padding: 1px 6px;
}
.watch-mini { font-size: var(--fs-12); color: #6b7290; }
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
.suggest.p0 { border-left-color: var(--c-alert); }
.suggest.p1 { border-left-color: #fbbf24; }
.suggest.p2 { border-left-color: #60a5fa; }
.suggest.p3 { border-left-color: var(--t2); }
.suggest-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.suggest-row em { color: #fbbf24; font-style: normal; font-size: var(--fs-12); }
.arrow { color: #8b93b0; font-size: 12px; }
.evidence {
  margin: 6px 0 0;
  color: #6b7290;
  font-size: var(--fs-12);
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
  font-size: var(--fs-12);
  font-weight: 700;
  border-radius: 4px;
  padding: 1px 5px;
  color: #0b0d12;
}
.prio.p0 { background: var(--c-alert); }
.prio.p1 { background: #fbbf24; }
.prio.p2 { background: #60a5fa; }
.prio.p3 { background: var(--t2); }
.spacer { flex: 1; }
.usage {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.usage-label { color: #8b93b0; font-size: 12px; }
.chip {
  font-size: var(--fs-12);
  color: #a9b0c8;
  background: #1a1d2a;
  border: 1px solid #2a2f45;
  border-radius: 8px;
  padding: 2px 8px;
}
.chip.busy { border-color: var(--accent); color: #cfc4ff; }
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
.draft:focus { border-color: var(--accent); }
.btn {
  background: #232840;
  border: 1px solid #2f3654;
  color: #cfd6ee;
  border-radius: 7px;
  padding: 3px 10px;
  font-size: 12px;
  cursor: pointer;
}
.btn:hover { border-color: var(--accent); color: #fff; }
.btn.primary { background: color-mix(in srgb, var(--accent) 45%, #232840); border-color: var(--accent); color: #ede9ff; }
.btn.ghost { background: transparent; }
/* ===== 可折叠板块统一标题：图标 + 加粗标题 + 数量徽标 + 展开箭头 ===== */
.fold-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.fold-head::-webkit-details-marker {
  display: none;
}
.fold-ico {
  font-size: 15px;
  line-height: 1;
}
.fold-title {
  font-size: var(--fs-13);
  font-weight: 800;
  letter-spacing: 0.3px;
  color: var(--t1);
}
.fold-badge {
  font-size: var(--fs-12);
  font-weight: 700;
  padding: 1px 8px;
  border-radius: 999px;
  color: #cfc4ff;
  background: color-mix(in srgb, var(--accent) 16%, #1d2133);
  border: 1px solid color-mix(in srgb, var(--accent) 42%, #2a2f45);
}
.fold-tip {
  font-size: var(--fs-12);
  color: #6b7290;
}
.fold-spacer {
  flex: 1;
}
.fold-caret::after {
  content: "▸";
  color: #8b93b0;
  font-size: 12px;
}
details[open] > summary .fold-caret::after {
  content: "▾";
}
details.hud-panel > summary {
  padding-bottom: 2px;
}
details.hud-panel[open] > summary {
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid #2a2f45;
}
.board {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  align-items: start;
  margin-top: 10px;
}
.col {
  background: #151824;
  border: 1px solid #2a2f45;
  border-radius: 12px;
  padding: 10px;
  min-height: 140px;
  /* 单栏最高 420px：卡片再多也只在本栏内滚动，整页不再被无限拉长 */
  max-height: 420px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.col-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
/* 栏内滚动区：栏头固定，工单在内部滚动 */
.col-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 2px;
}
@media (max-width: 1100px) {
  .board {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 700px) {
  .board {
    grid-template-columns: 1fr;
  }
  .col {
    max-height: 320px;
  }
}
.col-title { font-weight: 700; font-size: 13px; }
.col-count {
  font-size: var(--fs-12);
  color: #cfc4ff;
  background: #2a2350;
  border-radius: 8px;
  padding: 0 6px;
}
.col-hint { font-size: var(--fs-12); color: #6b7290; }
.ticket {
  background: #1a1d2a;
  border: 1px solid #2a2f45;
  border-left-width: 3px;
  border-radius: 10px;
  padding: 8px 10px;
}
.ticket.p0 { border-left-color: var(--c-alert); }
.ticket.p1 { border-left-color: #fbbf24; }
.ticket.p2 { border-left-color: #60a5fa; }
.ticket.p3 { border-left-color: var(--t2); }
/* 已结卡片压缩：历史单只留关键信息，不再把台账撑成一眼看不到头 */
.ticket.compact { padding: 6px 8px; }
.ticket.compact .ticket-title { font-size: 12px; }
.ticket.compact .ticket-why { display: none; }
.ticket.compact .ticket-acts { margin-top: 5px; }
.ticket-top { display: flex; align-items: center; gap: 6px; }
.ticket-title { font-size: 13px; flex: 1; word-break: break-all; }
.ticket-id { font-size: var(--fs-12); color: #6b7290; }
.ticket-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 5px;
  font-size: var(--fs-12);
  color: #8b93b0;
}
.res { color: #cfc4ff; }
.time { color: #6b7290; }
.ticket-why {
  margin: 5px 0 0;
  font-size: var(--fs-12);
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
  font-size: var(--fs-12);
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
  font-size: var(--fs-12);
  padding: 4px 8px;
  outline: none;
}
.inline-label { font-size: var(--fs-12); color: #8b93b0; }
.col-empty {
  color: #4c5270;
  font-size: var(--fs-12);
  text-align: center;
  padding: 12px 0;
}
.office-foot {
  margin: 4px 0 0;
  font-size: var(--fs-12);
  color: #6b7290;
  line-height: 1.7;
}
</style>
