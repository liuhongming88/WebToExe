<script setup lang="ts">
// 团队组织架构面板（V8.3 P0/P1.1）：五层职工一览 + 别名派活 + 专家召唤台。
// 数据源：agent_registry.json（v6.0 名册，L0/L1 实体 + L3 工人池）+ experts.json（L2）+ 已装插件（L4）。
// 2026-11-18 用户反馈后合并：原「专家中心」页签并入本页 —— 专家卡选人 + 写任务 + 召唤留在同一处，
// 避免两个页签各说一遍专家（团队页列名单、专家页能召唤却看不到组织关系）。
import { computed, nextTick, onMounted, ref } from "vue";
import { nameAlias, useEmployeeStore, type EmployeeMeta } from "../../stores/employee";
import { useToastStore } from "../../stores/toast";
import { useTeamWorkStore } from "../../stores/teamWork";
import { useTaskQueueStore } from "../../stores/taskQueue";
import { useDevmodeStore } from "../../stores/devmode";

interface WorkerRow {
  id: string;
  name: string;
  resource?: string;
}

const employee = useEmployeeStore();
const toast = useToastStore();
const teamWork = useTeamWorkStore();
const queue = useTaskQueueStore();
const dev = useDevmodeStore();

// ---- 并行派活（原面板是只读名册，2026-11-18 补上真正的派活入口）----
// 认领表保证「同一件活只允许一个员工负责」；执行仍走串行队列，
// 避免多员工同时编译把机器和网关打爆（串行是有意的，不是没实现）。
const workAgent = ref("");
const workText = ref("");
const workSeq = ref(0);
const workBoard = computed(() => teamWork.board);

async function assignWork() {
  const agent = workAgent.value.trim();
  const text = workText.value.trim();
  if (!agent || !text) {
    toast.push("先选一位员工，并写清要做什么", 3500);
    return;
  }
  const taskId = `W-${Date.now().toString(36)}-${(workSeq.value += 1)}`;
  const r = teamWork.assign(agent, taskId, text);
  if (!r.ok) {
    toast.push(r.reason || "派活失败", 5000);
    return;
  }
  // 与既有 @别名 派活同一入口：拼前缀进主脑流水线，不另造执行器
  queue.enqueue(`@${agent} ${text}`);
  workText.value = "";
  toast.push(`已派给「${agent}」，进入执行队列${dev.busy ? "（当前任务结束后开始）" : ""}`, 4000);
  if (!dev.busy) void dev.drainQueue();
}

function releaseWork(taskId: string, agent: string) {
  const ok = teamWork.release(taskId, agent);
  toast.push(ok ? "已释放，这件活可由他人接手" : "只有负责人本人能释放", 3500);
}

const workers = ref<WorkerRow[]>([]);
const resources = ref<Array<{ id: string; capacity: number; note: string }>>([]);
const registryVersion = ref("");
const copied = ref("");

/** 部门列文案：插件 → 插件池，专家 → 专家池（「专家中心」页签已撤，别再显示已经不存在的页签名） */
function displayDept(m: EmployeeMeta): string {
  if (m.kind === "plugin") return "插件池";
  if (m.layer === "L2") return m.dept && m.dept !== "专家中心" ? m.dept : "专家池";
  return m.dept || "";
}

// ---- 专家召唤台（原「专家中心」并入）----
const expertSelectedId = ref("");
/** L2 专家搜索：接入 129 位垂类专家后，名单较长，按名称/职责/垂类过滤 */
const expertQuery = ref("");
const expertTask = ref("");
const expertBusy = ref(false);
const expertResult = ref("");
const deskInput = ref<HTMLTextAreaElement | null>(null);
const expertSelected = computed(() => employee.experts.find((e) => e.id === expertSelectedId.value) ?? null);

/** 点行内「召唤」：选中该专家并把光标送进召唤台，少一次找输入框的动作 */
function pickExpert(id: string) {
  expertSelectedId.value = id;
  void nextTick(() => deskInput.value?.focus());
}

/** 召唤 = 人设提示词注入派发文本，走与 @专家 同一条总控流水线 */
async function summonExpert() {
  if (!expertSelected.value) {
    toast.push("先选一位专家", 3000);
    return;
  }
  const t = expertTask.value.trim();
  if (!t) {
    toast.push(`先说说要「${expertSelected.value.name}」做什么`, 4000);
    return;
  }
  expertBusy.value = true;
  expertResult.value = "";
  try {
    expertResult.value = await employee.dispatchExpert(expertSelected.value.id, t);
    expertTask.value = "";
  } finally {
    expertBusy.value = false;
  }
}

const LAYERS = [
  { id: "L0", label: "L0 总控（CEO）", icon: "👑", tip: "唯一入口：分类 / 派单 / 仲裁 / 广播" },
  { id: "L1", label: "L1 职能部门", icon: "🏢", tip: "部长与直属：各管一摊，对总控交付结论与证据" },
  { id: "L2", label: "L2 专家（特种兵）", icon: "🧑‍💼", tip: "按需召唤，人设注入同一条流水线" },
  { id: "L3", label: "L3 执行工人（资源池）", icon: "⚙️", tip: "无智能，只有确定性能力，由部长驱动" },
  { id: "L4", label: "L4 插件员工", icon: "🔌", tip: "一个插件 = 一名可派活员工" },
] as const;

/** 按层分组：L0/L1/L2 来自员工注册表，L4 来自已装插件，L3 来自名册工人池 */
const groups = computed(() => {
  const q = expertQuery.value.trim().toLowerCase();
  return LAYERS.map((l) => {
    let members = employee.all.filter((e) => (e.layer ?? "L1") === l.id);
    if (l.id === "L2" && q) {
      members = members.filter((e) =>
        [e.name, e.role, e.dept, ...(e.aliases ?? [])]
          .filter(Boolean)
          .some((s) => String(s).toLowerCase().includes(q)),
      );
    }
    return { ...l, members };
  });
});

const totalHead = computed(() => employee.all.length + workers.value.length);

/** 各层人数（顶部文案用，避免出现"编制 31 人"却没说清构成的含糊说法） */
const layerCount = computed(() => {
  const c: Record<string, number> = { L0: 0, L1: 0, L2: 0, L3: workers.value.length, L4: 0 };
  for (const e of employee.all) {
    const l = e.layer ?? "L1";
    c[l] = (c[l] ?? 0) + 1;
  }
  return c;
});

/** 状态灯：P0 静态口径（在岗 / 待命 / 已注册 / 空闲），P1 接调度后按 busy/blocked 刷新 */
function lampOf(layer?: string): { text: string; cls: string } {
  if (layer === "L0") return { text: "在岗", cls: "on" };
  if (layer === "L1") return { text: "在岗", cls: "on" };
  if (layer === "L2") return { text: "待命", cls: "standby" };
  if (layer === "L3") return { text: "空闲", cls: "idle" };
  return { text: "已注册", cls: "idle" };
}

/** 展示用别名：名册显式别名优先，专家等无别名者回落到 nameAlias（@编译 / @界面 / @环境） */
function displayAliases(m: { name: string; aliases?: string[] }): string[] {
  const explicit = (m.aliases ?? []).filter(Boolean);
  if (explicit.length) return explicit.slice(0, 4);
  const fallback = nameAlias(m.name);
  return fallback ? [fallback] : [];
}

/** 别名一键复制：粘到输入框即以该员工身份派活（零耦合，不改主输入框） */
async function copyAlias(alias: string) {
  const text = `@${alias} `;
  try {
    await navigator.clipboard.writeText(text);
    copied.value = alias;
    toast.push(`已复制「${text.trim()}」，粘到输入框后面接任务即可派活`, 4000);
    window.setTimeout(() => {
      if (copied.value === alias) copied.value = "";
    }, 1600);
  } catch {
    toast.push(`复制失败，请手动输入「${text.trim()}」`, 4000);
  }
}

onMounted(async () => {
  if (!employee.loaded) await employee.loadEmployees();
  // 专家默认选中第一位，进页面就能直接写任务（不必先点卡片）
  if (!expertSelectedId.value && employee.experts.length) expertSelectedId.value = employee.experts[0].id;
  // L3 工人池 + 资源容量：直接从名册读（emoji 状态灯在 P1 接调度）
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}agent_registry.json`);
    if (!res.ok) return;
    const data = await res.json();
    registryVersion.value = data?.version ?? "";
    const pool = data?.workers?.pool ?? [];
    workers.value = (Array.isArray(pool) ? pool : []).map((w: any) => ({
      id: String(w?.id ?? ""),
      name: String(w?.name ?? w?.id ?? ""),
      resource: w?.resource ? String(w.resource) : undefined,
    }));
    const r = data?.resources ?? {};
    resources.value = Object.entries(r).map(([id, v]: [string, any]) => ({
      id,
      capacity: Number(v?.capacity ?? 0),
      note: String(v?.note ?? ""),
    }));
  } catch {
    // 读不到工人池不影响 L0/L1/L2/L4 展示
  }
});
</script>

<template>
  <div class="team-panel">
    <div class="team-head">
      <div>
        <h3>团队组织架构</h3>
        <p class="team-sub">
          名册版本 <code>{{ registryVersion || "…" }}</code> ·
          在册 <strong>{{ totalHead }}</strong> 位（L0 总控 {{ layerCount.L0 }} · L1 部门/直属 {{ layerCount.L1 }}
          · L2 专家 {{ layerCount.L2 }} · L3 工人 {{ layerCount.L3 }} · L4 插件 {{ layerCount.L4 }}）
          · 点任意别名即复制 <code>@别名</code>，在输入框派活
        </p>
      </div>
      <span class="team-badge">{{ totalHead }} 在册</span>
    </div>

    <!-- 资源容量条：解释"能同时跑几单" -->
    <div v-if="resources.length" class="team-res">
      <span class="team-res-title">并行资源</span>
      <span
        v-for="r in resources"
        :key="r.id"
        class="team-res-chip"
        :title="r.note"
      >
        {{ r.id }} <b>{{ r.capacity > 0 ? r.capacity : "按额度" }}</b>
      </span>
    </div>

    <div v-for="g in groups" :key="g.id" class="team-layer">
      <div class="team-layer-head">
        <span class="team-layer-icon">{{ g.icon }}</span>
        <span class="team-layer-label">{{ g.label }}</span>
        <span class="team-layer-count">{{ g.members.length + (g.id === "L3" ? workers.length : 0) }}</span>
        <span class="team-layer-tip">{{ g.tip }}</span>
        <input
          v-if="g.id === 'L2'"
          v-model="expertQuery"
          class="expert-search"
          type="search"
          placeholder="搜索专家：名称 / 职责 / 垂类"
        />
      </div>

      <!-- L3 工人池 -->
      <div v-if="g.id === 'L3'" class="team-rows">
        <div v-for="w in workers" :key="w.id" class="team-row">
          <span class="team-lamp idle"></span>
          <span class="team-name">{{ w.name }}</span>
          <span class="team-dept">{{ w.resource ? `资源 ${w.resource}` : "确定性能力" }}</span>
          <span class="team-role">由部长驱动，不接用户指令</span>
          <span class="team-tail"><span class="team-lamp-text idle">空闲</span></span>
        </div>
        <div v-if="!workers.length" class="team-empty">工人池未读到（名册 workers 缺失）</div>
      </div>

      <!-- L0/L1/L2/L4 员工 -->
      <div v-else class="team-rows">
        <div v-for="m in g.members" :key="m.id" class="team-row">
          <span class="team-lamp" :class="lampOf(m.layer).cls"></span>
          <span class="team-name">{{ m.name }}</span>
          <span class="team-dept">{{ displayDept(m) }}</span>
          <span class="team-role" :title="m.role || ''">{{ m.role || "—" }}</span>
          <span class="team-alias">
            <button
              v-for="a in displayAliases(m)"
              :key="a"
              class="team-alias-chip"
              :class="{ done: copied === a }"
              :title="`复制 @${a} 用于派活`"
              @click="copyAlias(a)"
            >
              @{{ a }}
            </button>
          </span>
          <span class="team-tail">
            <button
              v-if="m.layer === 'L2'"
              class="team-summon"
              :title="`选中「${m.name}」并写任务召唤`"
              @click="pickExpert(m.id)"
            >
              召唤
            </button>
            <span class="team-lamp-text" :class="lampOf(m.layer).cls">{{ lampOf(m.layer).text }}</span>
          </span>
        </div>
        <div v-if="!g.members.length" class="team-empty">本层暂无员工</div>
      </div>

      <!-- L2 专家召唤台：选中的专家 + 任务 + 召唤（原专家中心页的核心能力） -->
      <div v-if="g.id === 'L2'" class="expert-desk">
        <div class="desk-head">
          <span class="desk-who">
            @{{ expertSelected ? expertSelected.name : "未选择（点上方专家行的「召唤」）" }}
          </span>
          <span v-if="expertSelected?.role" class="desk-role">{{ expertSelected.role }}</span>
          <span class="spacer"></span>
          <span class="desk-tip">Ctrl + Enter 召唤 · 人设注入主脑流水线</span>
        </div>
        <textarea
          ref="deskInput"
          v-model="expertTask"
          rows="3"
          class="desk-input"
          :placeholder="
            expertSelected
              ? `告诉「${expertSelected.name}」你要解决的问题，例如：这段 g++ 报错怎么修？`
              : '先在上方专家行点「召唤」选中一位'
          "
          @keydown.ctrl.enter.prevent="summonExpert"
        />
        <div class="desk-actions">
          <span v-if="expertResult" class="desk-result">{{ expertResult }}</span>
          <span class="spacer"></span>
          <button class="desk-btn" :disabled="expertBusy" @click="summonExpert">
            {{ expertBusy ? "专家处理中…" : "🚀 召唤专家" }}
          </button>
        </div>
      </div>
    </div>

    <!-- 并行派活：把活分给具体员工；认领表保证同一件活只有一个负责人 -->
    <div class="work-desk">
      <div class="desk-head">
        <span class="desk-who">🧩 并行派活</span>
        <span class="desk-tip">同一件活只允许一位负责人 · 执行由队列串行推进</span>
      </div>
      <div class="work-row">
        <select v-model="workAgent" class="work-select">
          <option value="">选员工…</option>
          <option v-for="e in employee.all" :key="e.id" :value="e.name">
            {{ e.name }}（{{ displayDept(e) }}）
          </option>
        </select>
        <input
          v-model="workText"
          class="work-input"
          placeholder="要这个员工做什么，例如：把销售大屏的空数据兜底补上"
          @keydown.enter.prevent="assignWork"
        />
        <button class="desk-btn" @click="assignWork">派活</button>
      </div>
      <div v-if="workBoard.length" class="work-board">
        <div v-for="row in workBoard" :key="row.agent" class="work-line">
          <span class="work-agent">@{{ row.agent }}</span>
          <span v-for="it in row.items" :key="it.taskId" class="work-item">
            {{ it.text || it.taskId }}
            <em>{{ Math.max(1, Math.ceil(it.leftMs / 60000)) }} 分钟后自动释放</em>
            <button class="work-x" @click="releaseWork(it.taskId, row.agent)">释放</button>
          </span>
        </div>
      </div>
      <div v-else class="work-empty">暂无在办任务：选员工 → 写任务 → 派活</div>
    </div>

    <div class="team-foot">
      P0 状态灯为静态口径（在岗 / 待命 / 空闲），调度器按 busy / blocked / faulted 刷新后改为实时。
      「并行派活」会同时写入责任认领与执行队列；执行串行是有意设计，避免并发编译打爆机器。
    </div>
  </div>
</template>

<style scoped>
.team-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}
.team-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.team-head h3 {
  margin: 0 0 4px;
  font-size: 14px;
  color: #f3f4f6;
}
.team-sub {
  margin: 0;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.7;
}
.team-sub code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(139, 92, 246, 0.16);
  color: #c4b5fd;
}
.team-badge {
  flex-shrink: 0;
  font-size: 11px;
  color: #a78bfa;
  border: 1px solid rgba(139, 92, 246, 0.35);
  border-radius: 999px;
  padding: 2px 8px;
}
.team-res {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border: 1px solid #262a33;
  border-radius: 10px;
  background: #14161b;
}
.team-res-title {
  font-size: 11px;
  color: #9ca3af;
}
.team-res-chip {
  font-size: 11px;
  color: #cbd5e1;
  border: 1px solid #374151;
  border-radius: 999px;
  padding: 1px 8px;
  cursor: help;
}
.team-res-chip b {
  color: #a78bfa;
}
.team-layer {
  border: 1px solid #262a33;
  border-radius: 10px;
  background: #14161b;
  overflow: hidden;
}
.team-layer-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background: #171922;
  border-bottom: 1px solid #262a33;
}
.team-layer-icon {
  font-size: 13px;
}
.team-layer-label {
  font-size: 12.5px;
  color: #e5e7eb;
  font-weight: 600;
}
.team-layer-count {
  font-size: 11px;
  color: #a78bfa;
  border: 1px solid rgba(139, 92, 246, 0.3);
  border-radius: 999px;
  padding: 0 6px;
}
.team-layer-tip {
  margin-left: auto;
  font-size: 11px;
  color: #6b7280;
}
.expert-search {
  width: 210px;
  margin-left: 12px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  outline: none;
}
.expert-search:focus {
  border-color: #8b5cf6;
}
.team-rows {
  display: flex;
  flex-direction: column;
}
.team-row {
  display: grid;
  /* 6 列：灯 / 名称 / 部门 / 职责 / 别名 / 尾列（召唤按钮 + 状态）。
     尾列合在一起，避免「召唤」单独占一列时把状态文字挤到下一行（r36 实测折行事故）。 */
  grid-template-columns: 10px 150px 120px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  border-bottom: 1px solid #1c1f26;
}
.team-row:last-child {
  border-bottom: 0;
}
.team-lamp {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #4b5563;
}
.team-lamp.on {
  background: #22c55e;
  box-shadow: 0 0 6px rgba(34, 197, 94, 0.5);
}
.team-lamp.standby {
  background: #f59e0b;
}
.team-lamp.idle {
  background: #4b5563;
}
.team-lamp-text {
  font-size: 11px;
  text-align: right;
  /* 加了「召唤」按钮后状态列被挤压，「待命」曾被折成两行（截图 r36-teamD 实测） */
  white-space: nowrap;
  flex-shrink: 0;
}
.team-lamp-text.on {
  color: #34d399;
}
.team-lamp-text.standby {
  color: #fbbf24;
}
.team-lamp-text.idle {
  color: #6b7280;
}
.team-name {
  font-size: 12.5px;
  color: #f3f4f6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.team-dept {
  font-size: 11px;
  color: #8b93a7;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.team-role {
  font-size: 11.5px;
  color: #9ca3af;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.team-alias {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.team-alias-chip {
  font-size: 10.5px;
  color: #c4b5fd;
  background: rgba(139, 92, 246, 0.14);
  border: 1px solid rgba(139, 92, 246, 0.3);
  border-radius: 999px;
  padding: 1px 7px;
  cursor: pointer;
  transition: all 0.15s;
}
.team-alias-chip:hover {
  background: rgba(139, 92, 246, 0.3);
  color: #fff;
}
.team-alias-chip.done {
  background: rgba(34, 197, 94, 0.2);
  border-color: rgba(34, 197, 94, 0.45);
  color: #86efac;
}
.team-empty {
  padding: 12px;
  font-size: 11.5px;
  color: #6b7280;
  text-align: center;
}
.team-foot {
  font-size: 11px;
  color: #6b7280;
  line-height: 1.6;
}

/* ---- 行内召唤按钮（仅 L2 专家行） ---- */
.team-tail {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.team-summon {
  flex-shrink: 0;
  font-size: 10px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid rgba(139, 92, 246, 0.45);
  background: rgba(139, 92, 246, 0.14);
  color: #c4b5fd;
  cursor: pointer;
}
.team-summon:hover {
  background: rgba(139, 92, 246, 0.3);
  color: #fff;
}

/* ---- 专家召唤台（原专家中心并入） ---- */
.expert-desk {
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px solid rgba(139, 92, 246, 0.35);
  border-radius: 10px;
  background: rgba(17, 24, 39, 0.6);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.desk-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.desk-who {
  font-size: 12px;
  font-weight: 700;
  color: #c4b5fd;
}
.desk-role {
  font-size: 10px;
  color: #8b93b0;
  max-width: 46%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.desk-tip {
  font-size: 10px;
  color: #6b7280;
}
.spacer {
  flex: 1;
}
/* 并行派活 */
.work-desk {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid #374151;
  border-radius: 10px;
  background: #0f172a;
}
.work-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.work-select {
  flex: 0 0 180px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  outline: none;
}
.work-select:focus {
  border-color: #8b5cf6;
}
.work-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  outline: none;
}
.work-input:focus {
  border-color: #8b5cf6;
}
.work-board {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.work-line {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 11px;
}
.work-agent {
  color: #93c5fd;
  font-weight: 700;
}
.work-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  background: #1f2937;
  color: #d1d5db;
  max-width: 100%;
}
.work-item em {
  color: #9ca3af;
  font-style: normal;
  font-size: 10px;
}
.work-x {
  border: none;
  background: transparent;
  color: #fca5a5;
  font-size: 10px;
  cursor: pointer;
  padding: 0 2px;
}
.work-x:hover {
  color: #f87171;
  text-decoration: underline;
}
.work-empty {
  font-size: 11px;
  color: #6b7280;
}
.desk-input {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: #e5e7eb;
  font-size: 12px;
  line-height: 1.6;
  outline: none;
}
.desk-input:focus {
  border-color: #8b5cf6;
}
.desk-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.desk-result {
  flex: 1;
  font-size: 11px;
  color: #6ee7b7;
  line-height: 1.6;
  max-height: 60px;
  overflow-y: auto;
}
.desk-btn {
  padding: 6px 16px;
  border: none;
  border-radius: 8px;
  background: linear-gradient(135deg, #7c3aed, #a855f7);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  flex-shrink: 0;
}
.desk-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
</style>
