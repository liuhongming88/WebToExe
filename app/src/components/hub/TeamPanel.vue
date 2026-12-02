<script setup lang="ts">
// 团队组织架构面板（V8.3 P0/P1.1）：五层职工一览 + 别名派活 + 专家召唤台。
// 数据源：agent_registry.json（v6.0 名册，L0/L1 实体 + L3 工人池）+ experts.json（L2）+ 已装插件（L4）。
// 2026-11-18 用户反馈后合并：原「专家中心」页签并入本页 —— 专家卡选人 + 写任务 + 召唤留在同一处，
// 避免两个页签各说一遍专家（团队页列名单、专家页能召唤却看不到组织关系）。
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { nameAlias, useEmployeeStore, type EmployeeMeta } from "../../stores/employee";
import { useToastStore } from "../../stores/toast";
import { useTeamWorkStore } from "../../stores/teamWork";
import { useTeamCollaborationStore } from "../../stores/teamCollaboration";
import type { CollaborationSession, CollaborationTask, CollaborationTaskStatus } from "../../utils/teamCollaboration";
import { useTaskQueueStore } from "../../stores/taskQueue";
import { useDevmodeStore } from "../../stores/devmode";
import { useAgentStore } from "../../stores/agent";
import { api } from "../../api/invoke";

interface WorkerRow {
  id: string;
  name: string;
  resource?: string;
}

const employee = useEmployeeStore();
const toast = useToastStore();
const teamWork = useTeamWorkStore();
const collab = useTeamCollaborationStore();
const queue = useTaskQueueStore();
const dev = useDevmodeStore();

// ---- 并行派活（原面板是只读名册，2026-11-18 补上真正的派活入口）----
// 认领表保证「同一件活只允许一个员工负责」；执行仍走串行队列，
// 避免多员工同时编译把机器和网关打爆（串行是有意的，不是没实现）。
const workAgent = ref("");
const workText = ref("");
const workSeq = ref(0);
const workBoard = computed(() => teamWork.board);

// ---- 专家 / AI 员工协作室：只读子任务真实并行，最终写盘仍回主流水线 ----
const collabGoal = ref("");
const collabSelected = ref<string[]>([]);
const collabInstructions = ref<Record<string, string>>({});
const collabBusy = ref(false);
const collabViewId = ref("");
const collabSession = computed(() =>
  collab.sessions.find((s) => s.id === collabViewId.value) ?? collab.active,
);
const collabBoard = computed(() => collabSession.value?.blackboard.slice(-30) ?? []);
const collabDoneCount = computed(() =>
  collabSession.value?.tasks.filter((t) => t.status === "done" || t.status === "failed" || t.status === "skipped").length ?? 0,
);

function canCollaborate(m: EmployeeMeta): boolean {
  return (m.kind === "agent" || m.kind === "expert") &&
    m.id !== "orchestrator_agent" && m.id !== "reviewer_agent";
}

function toggleCollab(id: string) {
  if (collabSelected.value.includes(id)) {
    collabSelected.value = collabSelected.value.filter((x) => x !== id);
    return;
  }
  if (collabSelected.value.length >= 4) {
    toast.push("一个协作单最多 4 位员工；请拆成另一个协作单", 3500);
    return;
  }
  collabSelected.value = [...collabSelected.value, id];
}

function collabName(id: string): string {
  return employee.all.find((e) => e.id === id)?.name ?? id;
}

function viewCollab(id: string) {
  collabViewId.value = id;
  collab.select(id);
}

const COLLAB_TASK_LABEL: Record<CollaborationTaskStatus, string> = {
  queued: "等待上游",
  running: "执行中",
  done: "已交付",
  failed: "失败",
  skipped: "已跳过",
};

function collabTaskLabel(task: CollaborationTask): string {
  return task.status === "queued" && !task.dependsOn.length ? "可并行" : COLLAB_TASK_LABEL[task.status];
}

function collabStatusLabel(session: CollaborationSession): string {
  return { draft: "待启动", running: "协作中", done: "已完成", partial: "部分完成", failed: "失败" }[session.status];
}

// ---- 🌐 并行任务译中文：专家交付/统一汇总可能是英文，就地翻译，不改原数据 ----
const taskZh = ref<Record<string, string>>({});
const summaryZh = ref<Record<string, string>>({});
const translatingKey = ref("");
const translatingSummary = ref(false);

/** 调后端免费池翻译（复用 skill_translate）；模型原样返回英文时视为失败 */
async function translatePair(key: string, text: string): Promise<string> {
  const r = await api.skillTranslate([{ key, name: "", desc: text }]);
  const zh = (r?.[0]?.desc ?? "").trim();
  return zh && zh !== text.trim() ? zh : "";
}

async function translateTaskOutput(task: CollaborationTask) {
  const text = task.output?.summary?.trim();
  if (!text || translatingKey.value) return;
  translatingKey.value = task.id;
  try {
    const zh = await translatePair(`task:${task.id}`, text);
    if (zh) {
      taskZh.value[task.id] = zh;
      toast.push("🌐 已译成中文");
    } else {
      toast.push("翻译未生效：免费池额度不足或模型不可用，已保持原文", 4500);
    }
  } catch (e) {
    toast.push(`翻译失败：${String(e)}`, 4500);
  } finally {
    translatingKey.value = "";
  }
}

async function translateCollabSummary() {
  const s = collabSession.value;
  const text = s?.summary?.trim();
  if (!s || !text || translatingSummary.value) return;
  translatingSummary.value = true;
  try {
    const zh = await translatePair(`summary:${s.id}`, text);
    if (zh) {
      summaryZh.value[s.id] = zh;
      toast.push("🌐 统一汇总已译成中文");
    } else {
      toast.push("翻译未生效：免费池额度不足或模型不可用，已保持原文", 4500);
    }
  } catch (e) {
    toast.push(`翻译失败：${String(e)}`, 4500);
  } finally {
    translatingSummary.value = false;
  }
}

async function startCollaboration() {
  const goal = collabGoal.value.trim();
  if (!goal) {
    toast.push("先写清这次团队协作的总目标", 3500);
    return;
  }
  if (collabSelected.value.length < 2) {
    toast.push("至少在员工名单中选择 2 位「协作」成员", 3500);
    return;
  }
  const members = collabSelected.value.flatMap((id) => {
    const e = employee.all.find((x) => x.id === id);
    return e && e.kind !== "plugin"
      ? [{ id: e.id, name: e.name, kind: e.kind, role: e.role, persona: e.persona, inputs: e.inputs, outputs: e.outputs, skills: e.skills }]
      : [];
  });
  const session = collab.create(goal, members, collabInstructions.value);
  if (!session) {
    toast.push("协作单创建失败，请检查成员与任务内容", 4000);
    return;
  }
  collabViewId.value = session.id;
  collabBusy.value = true;
  try {
    const done = await collab.run(session.id);
    toast.push(
      done?.status === "done" ? "团队协作完成，独立仲裁与共享记录已入库" : "协作未全部通过，请查看失败节点与冲突记录",
      4500,
    );
  } finally {
    collabBusy.value = false;
  }
}

async function executeCollaboration() {
  const session = collabSession.value;
  if (!session?.summary || session.status === "running") return;
  const prompt = [
    "【团队协作已完成，以下结论来自独立专家交付与第三方仲裁】",
    `【原始需求】${session.goal}`,
    session.summary,
    "请把汇总结论作为执行依据继续完成真实写码、构建与验证；冲突未解决或证据不足的地方不得谎称已完成。",
  ].join("\n\n");
  const { useOrchestratorStore } = await import("../../stores/orchestrator");
  const ok = await useOrchestratorStore().dispatch(prompt);
  toast.push(ok ? "汇总结论已交回执行流水线（写盘与编译保持串行）" : "执行流水线未受理，请查看日志", 4000);
}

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
const resources = ref<Array<{ id: string; capacity: number; note: string; actual: string }>>([]);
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
    const receipt = await employee.dispatchExpert(expertSelected.value.id, t);
    expertResult.value = receipt;
    expertTask.value = "";
    // 断点2 修复：后台跟踪本轮任务终态，把真实「生成→编译→验证」结果补进回执，
    // 不再只停留在「已接管」受理文案（否则用户在专家面板看不到任务编译过没过）。
    void trackExpertOutcome(receipt);
  } finally {
    expertBusy.value = false;
  }
}

// —— 断点2：召唤台回执的终态跟踪（token 防过期回写；卸载即放弃） ——
let expertOutcomeToken = 0;

async function trackExpertOutcome(receipt: string) {
  const agent = useAgentStore();
  const token = ++expertOutcomeToken;
  const initialPhase = agent.phase;
  let sawRunning = false; // 本轮任务是否已进入运行态（区分「本轮回执」与「上一任务残留终态」）
  const t0 = Date.now();
  while (Date.now() - t0 < 600_000) {
    if (token !== expertOutcomeToken) return; // 新一轮召唤已开始，放弃过期回写
    const ph = agent.phase;
    if (ph === "success" || ph === "failed") {
      // 终态且（相位已偏离初始 或 本轮见过运行态）→ 确属本轮任务的新终态，落结果
      if (ph !== initialPhase || sawRunning) {
        if (token !== expertOutcomeToken) return;
        expertResult.value =
          ph === "success"
            ? `✅ ${receipt}\n✔ 编译验证通过`
            : `❌ ${receipt}\n✘ 未通过：${(agent.status || "请查看构建日志").slice(0, 200)}`;
        return;
      }
      // 相位未变且未见过运行态：可能是上一任务残留的终态，继续等本轮真正启动
    } else if (ph !== "idle") {
      sawRunning = true; // waiting/compiling/testing/cooldown/paused 等运行态
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  // 超时：如实保留「执行中」，绝不静默吞掉
  if (token === expertOutcomeToken && !expertResult.value.includes("✅") && !expertResult.value.includes("❌")) {
    expertResult.value = `${receipt}\n⏳ 仍在执行中（详见左侧构建进度 / 日志面板）`;
  }
}

onBeforeUnmount(() => {
  // 离开面板即放弃所有在途的终态跟踪，防止卸载后回写 DOM 状态
  expertOutcomeToken += 1;
});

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

/** 普通任务（dev.generate / 纯聊天 / 编译修复）没有 collab session，靠 devmode.currentJob
 *  映射到真实在岗员工，否则员工状态灯永远全灭、看不出「谁在干活」。 */
const JOB_EMPLOYEE: Record<string, string> = {
  chat: "orchestrator_agent",
  plan: "requirement_analyst",
  analysis: "requirement_analyst",
  code: "executor_agent",
  build: "executor_agent",
  fix: "healer_agent",
  knowledge: "skill_agent",
  desktop: "web_ai_manager_agent",
};
const JOB_LABEL: Record<string, string> = {
  chat: "对话中",
  plan: "拆需求中",
  analysis: "分析中",
  code: "编码中",
  build: "构建中",
  fix: "修复中",
  knowledge: "知识抽取",
  desktop: "桌面操作",
};

/** 状态灯：协作运行时显示真实任务状态；普通任务靠 currentJob 点亮在岗者；其余保留组织在岗口径 */
function lampOf(layer?: string, employeeId = ""): { text: string; cls: string } {
  const activeRun = collab.sessions.find((s) => s.status === "running");
  const task = activeRun?.tasks.find((t) => t.employeeId === employeeId);
  if (task?.status === "running") return { text: "协作中", cls: "busy" };
  if (task?.status === "done") return { text: "已交付", cls: "on" };
  if (task?.status === "failed") return { text: "失败", cls: "fault" };
  if (task?.status === "queued") return { text: "等待上游", cls: "standby" };
  // 普通任务的实时状态：dev.busy + currentJob → 命中者亮「执行中」
  if (dev.busy && dev.currentJob) {
    const owner = JOB_EMPLOYEE[dev.currentJob] ?? "";
    if (owner && owner === employeeId) {
      return { text: JOB_LABEL[dev.currentJob] ?? "执行中", cls: "busy" };
    }
  }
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
      // 实况口径（P1-5）：名册声明的是设计容量，这里必须如实标当前代码真正做到的闸门，
      // 否则「声明 2 路并行」会让人以为真能并行 2 单（实际是全局串行）。
      actual: String(v?.actual ?? "未闸（按额度）"),
    }));
  } catch {
    // 读不到工人池不影响 L0/L1/L2/L4 展示
  }
});
</script>

<template>
  <div class="team-panel">
    <!-- 专家名册载入提示：名册 + 插件清单拉取要几秒，切进专家页不再静默卡住 -->
    <div v-if="employee.loading" class="team-loading" role="status">
      <span class="team-loading-spin" aria-hidden="true" />
      正在载入专家，请稍后！
    </div>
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

    <!-- 任务执行中：当前在岗岗位 + 员工，让「谁在干活」一眼可见（普通任务也生效） -->
    <div v-if="dev.busy" class="team-live" role="status">
      <span class="team-live-dot" aria-hidden="true" />
      <span class="team-live-text">任务执行中 · 当前阶段</span>
      <strong class="team-live-job">{{ JOB_LABEL[dev.currentJob] || "处理中" }}</strong>
      <span v-if="JOB_EMPLOYEE[dev.currentJob]" class="team-live-who">
        {{ employee.all.find((e) => e.id === JOB_EMPLOYEE[dev.currentJob])?.name || JOB_EMPLOYEE[dev.currentJob] }}
      </span>
      <span v-if="dev.reasonSeen && !dev.streamSeenText" class="team-live-think">思考中…</span>
    </div>

    <!-- 资源容量条：声明容量 + 代码实况（P1-5 文案与实现对齐，不再只报设计值） -->
    <div v-if="resources.length" class="team-res">
      <span class="team-res-title">并行资源</span>
      <span
        v-for="r in resources"
        :key="r.id"
        class="team-res-chip"
        :title="r.note"
      >
        {{ r.id }} <b>{{ r.capacity > 0 ? r.capacity : "按额度" }}</b>
        <i class="team-res-actual">{{ r.actual }}</i>
      </span>
    </div>

    <!-- 真正的并行协作：独立交付 → 共享黑板 → 第三方仲裁 → 单写者执行 -->
    <div class="collab-desk">
      <div class="desk-head">
        <span class="desk-who">专家协作室</span>
        <span class="desk-tip">2–4 位员工独立并行 · 结构化交付 · 质检仲裁 · 黑板留痕</span>
        <span class="spacer"></span>
        <span v-if="collabSession" class="collab-session-state" :class="collabSession.status">
          {{ collabStatusLabel(collabSession) }}
        </span>
      </div>
      <textarea
        v-model="collabGoal"
        class="desk-input"
        rows="2"
        placeholder="写清团队要共同解决的总目标，例如：审查这个数据大屏方案，分别给出需求验收与安全风险，最后形成统一实施计划"
      />
      <div class="collab-picker">
        <span class="collab-label">协作成员 {{ collabSelected.length }}/4</span>
        <button
          v-for="id in collabSelected"
          :key="id"
          class="collab-member-chip"
          title="移出协作单"
          @click="toggleCollab(id)"
        >
          {{ collabName(id) }} ×
        </button>
        <span v-if="!collabSelected.length" class="collab-hint">在下方 L1 / L2 员工行点击「协作」加入；质检部长自动作为独立仲裁</span>
      </div>
      <div v-for="id in collabSelected" :key="`assignment-${id}`" class="collab-assignment">
        <span>{{ collabName(id) }}</span>
        <input
          v-model="collabInstructions[id]"
          :placeholder="`分给${collabName(id)}的独立子任务；留空则按岗位职责围绕总目标交付`"
        />
      </div>
      <div class="desk-actions">
        <span class="desk-tip">并行仅用于只读分析 / 设计 / 评审；不会并发写盘或编译</span>
        <span class="spacer"></span>
        <button class="desk-btn" :disabled="collabBusy || collab.running" @click="startCollaboration">
          {{ collabBusy ? "团队协作中…" : "启动并行协作" }}
        </button>
      </div>

      <div v-if="collabSession" class="collab-session">
        <div class="collab-session-head">
          <strong>{{ collabSession.id }}</strong>
          <span>{{ collabDoneCount }}/{{ collabSession.tasks.length }} 节点已收敛</span>
          <span class="spacer"></span>
          <select v-if="collab.sessions.length > 1" v-model="collabViewId" @change="viewCollab(collabViewId)">
            <option v-for="s in collab.sessions" :key="s.id" :value="s.id">{{ s.id }} · {{ collabStatusLabel(s) }}</option>
          </select>
        </div>
        <div class="collab-progress">
          <i :style="{ width: `${(collabDoneCount / collabSession.tasks.length) * 100}%` }"></i>
        </div>
        <div class="collab-goal">{{ collabSession.goal }}</div>

        <div class="collab-tasks">
          <div v-for="task in collabSession.tasks" :key="task.id" class="collab-task" :class="task.status">
            <div class="collab-task-head">
              <strong>{{ task.id }} · {{ task.employeeName }}</strong>
              <span class="collab-task-state" :class="task.status">{{ collabTaskLabel(task) }}</span>
              <button
                v-if="task.output?.summary"
                class="collab-zh-btn"
                :disabled="translatingKey === task.id"
                title="把该专家交付摘要译成简体中文（免费池，失败保持原文）"
                @click="translateTaskOutput(task)"
              >
                {{ translatingKey === task.id ? "翻译中…" : "🌐 译中文" }}
              </button>
            </div>
            <div class="collab-task-meta">
              {{ task.dependsOn.length ? `DAG 上游：${task.dependsOn.join("、")}` : "独立节点：可与其他成员并行" }}
              · 契约：{{ task.expectedOutputs.join(" / ") }}
            </div>
            <div class="collab-task-instruction">{{ task.instruction }}</div>
            <div v-if="task.error" class="collab-error">{{ task.error }}</div>
            <div v-if="task.output" class="collab-output">
              <p>{{ task.output.summary }}</p>
              <p v-if="taskZh[task.id]" class="collab-zh">{{ taskZh[task.id] }}</p>
              <details>
                <summary>查看交付、证据与风险</summary>
                <pre>{{ task.output.deliverable }}</pre>
                <div class="collab-evidence">证据：{{ task.output.evidence.join("；") || "未提供（待验证）" }}</div>
                <div v-if="task.output.risks.length" class="collab-error">风险：{{ task.output.risks.join("；") }}</div>
              </details>
              <div class="collab-verdict" :class="{ invalid: !task.output.contractOk }">
                {{ task.output.verdict }} · {{ Math.round(task.output.confidence * 100) }}%
                · {{ task.output.contractOk ? "交付契约通过" : `契约待修：${task.output.contractIssues.join("、")}` }}
              </div>
            </div>
          </div>
        </div>

        <div v-if="collabSession.conflicts.length" class="collab-conflicts">
          <strong>冲突仲裁（{{ collabSession.conflicts.length }}）</strong>
          <div v-for="conflict in collabSession.conflicts" :key="conflict.id" class="collab-conflict">
            <span>{{ conflict.topic }}：{{ conflict.detail }}</span>
            <em v-if="conflict.resolution">仲裁建议：{{ conflict.resolution }}</em>
          </div>
        </div>

        <div v-if="collabSession.summary" class="collab-summary">
          <strong>统一汇总</strong>
          <button
            class="collab-zh-btn"
            :disabled="translatingSummary"
            title="把统一汇总译成简体中文（免费池，失败保持原文）"
            @click="translateCollabSummary"
          >
            {{ translatingSummary ? "翻译中…" : "🌐 译中文" }}
          </button>
          <pre>{{ collabSession.summary }}</pre>
          <pre v-if="summaryZh[collabSession.id]" class="collab-zh-pre">{{ summaryZh[collabSession.id] }}</pre>
          <button class="desk-btn" :disabled="collab.running" @click="executeCollaboration">按汇总结论进入执行流水线</button>
        </div>

        <details class="collab-blackboard">
          <summary>共享黑板（最近 {{ collabBoard.length }} 条，重启后保留）</summary>
          <div v-for="entry in collabBoard" :key="entry.seq" class="collab-board-entry">
            <span>#{{ entry.seq }} · {{ entry.authorName }} · {{ entry.kind }}</span>
            <pre>{{ entry.text }}</pre>
          </div>
        </details>
      </div>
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
          <span class="team-lamp" :class="lampOf(m.layer, m.id).cls"></span>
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
              v-if="canCollaborate(m)"
              class="team-summon"
              :class="{ selected: collabSelected.includes(m.id) }"
              :title="collabSelected.includes(m.id) ? '移出并行协作单' : '加入并行协作单'"
              @click="toggleCollab(m.id)"
            >
              {{ collabSelected.includes(m.id) ? "已选" : "协作" }}
            </button>
            <button
              v-if="m.layer === 'L2'"
              class="team-summon"
              :title="`选中「${m.name}」并写任务召唤`"
              @click="pickExpert(m.id)"
            >
              召唤
            </button>
            <span class="team-lamp-text" :class="lampOf(m.layer, m.id).cls">{{ lampOf(m.layer, m.id).text }}</span>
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

    <!-- 责任派活：认领表保证同一件活只有一个负责人，执行保持串行 -->
    <div class="work-desk">
      <div class="desk-head">
        <span class="desk-who">责任派活（串行执行）</span>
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
      协作运行时状态灯显示真实的协作中 / 已交付 / 失败。专家协作室并行处理只读交付；
      责任派活与最终写盘、编译仍由单写者流水线串行推进，避免多人同时改坏同一项目。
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
/* 专家名册载入提示条：琥珀描边 + 旋转圈，文案与用户锁定口径一致 */
.team-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border: 1px solid rgba(255, 196, 92, 0.45);
  border-radius: 10px;
  background: rgba(255, 196, 92, 0.1);
  color: #ffcf6b;
  font-size: 13px;
  font-weight: 600;
}
.team-loading-spin {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 196, 92, 0.3);
  border-top-color: #ffcf6b;
  border-radius: 50%;
  animation: team-loading-rot 0.8s linear infinite;
}
@keyframes team-loading-rot { to { transform: rotate(360deg); } }
.team-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.team-head h3 {
  margin: 0 0 4px;
  font-size: 14px;
  color: var(--t1);
}
.team-sub {
  margin: 0;
  font-size: 12px;
  color: var(--t2);
  line-height: 1.7;
}
.team-sub code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(139, 92, 246, 0.16);
  color: var(--accent);
}
.team-badge {
  flex-shrink: 0;
  font-size: var(--fs-12);
  color: var(--accent);
  border: 1px solid rgba(139, 92, 246, 0.35);
  border-radius: 999px;
  padding: 2px 8px;
}
/* 任务执行中状态条：呼吸绿点 + 当前阶段，普通任务也能看到「谁在干活」 */
.team-live {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border: 1px solid rgba(63, 185, 80, 0.35);
  border-radius: 10px;
  background: rgba(63, 185, 80, 0.1);
  font-size: 12px;
  color: #8b949e;
}
.team-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #3fb950;
  box-shadow: 0 0 0 3px rgba(63, 185, 80, 0.18);
  animation: team-live-pulse 1.4s ease-in-out infinite;
}
@keyframes team-live-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.82); }
}
.team-live-job {
  color: #7ee787;
  font-weight: 600;
}
.team-live-who {
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid rgba(126, 231, 135, 0.3);
  color: #9be9a8;
  font-size: var(--fs-12);
}
.team-live-think {
  margin-left: auto;
  font-size: var(--fs-12);
  color: #8b949e;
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
  font-size: var(--fs-12);
  color: var(--t2);
}
.team-res-chip {
  font-size: var(--fs-12);
  color: var(--t2);
  border: 1px solid #374151;
  border-radius: 999px;
  padding: 1px 8px;
  cursor: help;
}
.team-res-chip b {
  color: var(--accent);
}
/* 实况标签：和紫色「声明容量」区分开，一眼看出哪些是真闸、哪些还是靠串行 */
.team-res-actual {
  margin-left: 4px;
  font-style: normal;
  font-size: var(--fs-12);
  color: var(--t2);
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
  font-size: var(--fs-13);
  color: var(--t1);
  font-weight: 600;
}
.team-layer-count {
  font-size: var(--fs-12);
  color: var(--accent);
  border: 1px solid rgba(139, 92, 246, 0.3);
  border-radius: 999px;
  padding: 0 6px;
}
.team-layer-tip {
  margin-left: auto;
  font-size: var(--fs-12);
  color: var(--t3);
}
.expert-search {
  width: 210px;
  margin-left: 12px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: var(--t1);
  font-size: 12px;
  outline: none;
}
.expert-search:focus {
  border-color: var(--accent);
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
  background: var(--t3);
}
.team-lamp.on {
  background: #22c55e;
  box-shadow: 0 0 6px rgba(34, 197, 94, 0.5);
}
.team-lamp.standby {
  background: #f59e0b;
}
.team-lamp.busy {
  background: var(--accent);
  box-shadow: 0 0 7px rgba(96, 165, 250, 0.65);
}
.team-lamp.fault {
  background: var(--c-alert);
}
.team-lamp.idle {
  background: var(--t3);
}
.team-lamp-text {
  font-size: var(--fs-12);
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
.team-lamp-text.busy {
  color: var(--accent);
}
.team-lamp-text.fault {
  color: var(--c-alert);
}
.team-lamp-text.idle {
  color: var(--t3);
}
.team-name {
  font-size: var(--fs-13);
  color: var(--t1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.team-dept {
  font-size: var(--fs-12);
  color: var(--t2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.team-role {
  font-size: var(--fs-12);
  color: var(--t2);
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
  font-size: var(--fs-12);
  color: var(--accent);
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
  font-size: var(--fs-12);
  color: var(--t3);
  text-align: center;
}
.team-foot {
  font-size: var(--fs-12);
  color: var(--t3);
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
  font-size: var(--fs-12);
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid rgba(139, 92, 246, 0.45);
  background: rgba(139, 92, 246, 0.14);
  color: var(--accent);
  cursor: pointer;
}
.team-summon:hover {
  background: rgba(139, 92, 246, 0.3);
  color: #fff;
}
.team-summon.selected {
  color: #86efac;
  border-color: rgba(34, 197, 94, 0.45);
  background: rgba(34, 197, 94, 0.15);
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
  color: var(--accent);
}
.desk-role {
  font-size: var(--fs-12);
  color: var(--t2);
  max-width: 46%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.desk-tip {
  font-size: var(--fs-12);
  color: var(--t3);
}
.spacer {
  flex: 1;
}
/* ---- 专家协作室：DAG 进度、独立交付、冲突与黑板 ---- */
.collab-desk {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px;
  border: 1px solid rgba(96, 165, 250, 0.34);
  border-radius: 10px;
  background: linear-gradient(145deg, rgba(15, 23, 42, 0.96), rgba(17, 24, 39, 0.88));
}
.collab-session-state,
.collab-task-state {
  flex-shrink: 0;
  padding: 1px 7px;
  border: 1px solid #374151;
  border-radius: 999px;
  color: var(--t2);
  font-size: var(--fs-12);
  white-space: nowrap;
}
.collab-session-state.running,
.collab-task-state.running {
  color: var(--accent);
  border-color: rgba(96, 165, 250, 0.5);
  background: rgba(59, 130, 246, 0.12);
}
.collab-session-state.done,
.collab-task-state.done {
  color: #86efac;
  border-color: rgba(34, 197, 94, 0.4);
}
.collab-session-state.partial,
.collab-task-state.queued {
  color: #fcd34d;
  border-color: rgba(245, 158, 11, 0.4);
}
.collab-session-state.failed,
.collab-task-state.failed {
  color: var(--c-alert);
  border-color: rgba(239, 68, 68, 0.45);
}
.collab-picker {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.collab-label {
  color: var(--accent);
  font-size: var(--fs-12);
  font-weight: 700;
}
.collab-hint {
  color: var(--t3);
  font-size: var(--fs-12);
}
.collab-member-chip {
  padding: 2px 8px;
  border: 1px solid rgba(96, 165, 250, 0.35);
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.12);
  color: #bfdbfe;
  font-size: var(--fs-12);
  cursor: pointer;
}
.collab-member-chip:hover {
  border-color: var(--accent);
  color: #fff;
}
.collab-assignment {
  display: grid;
  grid-template-columns: minmax(100px, 160px) minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}
.collab-assignment > span {
  overflow: hidden;
  color: var(--t2);
  font-size: var(--fs-12);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.collab-assignment input,
.collab-session-head select {
  min-width: 0;
  padding: 5px 9px;
  border: 1px solid #374151;
  border-radius: 7px;
  outline: none;
  background: #111827;
  color: var(--t2);
  font-size: var(--fs-12);
}
.collab-assignment input:focus,
.collab-session-head select:focus {
  border-color: var(--accent);
}
.collab-session {
  display: flex;
  flex-direction: column;
  gap: 9px;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid #293244;
}
.collab-session-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--t2);
  font-size: var(--fs-12);
}
.collab-session-head strong {
  color: #bfdbfe;
  font-size: var(--fs-12);
}
.collab-progress {
  height: 3px;
  overflow: hidden;
  border-radius: 999px;
  background: #1f2937;
}
.collab-progress i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent), var(--accent));
  transition: width 0.25s ease;
}
.collab-goal {
  color: var(--t2);
  font-size: var(--fs-12);
  line-height: 1.6;
  white-space: pre-wrap;
}
.collab-tasks {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.collab-task {
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid #2b3445;
  border-radius: 8px;
  background: rgba(17, 24, 39, 0.72);
}
.collab-task.running {
  border-color: rgba(96, 165, 250, 0.55);
}
.collab-task.failed {
  border-color: rgba(239, 68, 68, 0.45);
}
.collab-task-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.collab-task-head strong {
  overflow: hidden;
  color: var(--t1);
  font-size: var(--fs-12);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.collab-task-meta {
  margin-top: 5px;
  color: #6f7d95;
  font-size: var(--fs-12);
  line-height: 1.5;
}
.collab-task-instruction {
  margin-top: 5px;
  color: var(--t2);
  font-size: var(--fs-12);
  line-height: 1.55;
  white-space: pre-wrap;
}
.collab-output {
  margin-top: 7px;
  padding-top: 7px;
  border-top: 1px solid #263044;
}
.collab-output p {
  margin: 0 0 5px;
  color: var(--t2);
  font-size: var(--fs-12);
  line-height: 1.55;
}
/* 🌐 并行任务译中文：琥珀描边按钮 + 中文结果高亮块（不改原交付） */
.collab-zh-btn {
  flex: 0 0 auto;
  padding: 2px 8px;
  border-radius: 7px;
  border: 1px dashed rgba(251, 191, 36, 0.55);
  background: rgba(251, 191, 36, 0.08);
  color: #fbbf24;
  font-size: var(--fs-12);
  cursor: pointer;
}
.collab-zh-btn:hover:not(:disabled) {
  background: rgba(251, 191, 36, 0.18);
}
.collab-zh-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.collab-zh {
  margin: 0 0 6px;
  padding: 6px 8px;
  border-left: 2px solid rgba(251, 191, 36, 0.6);
  border-radius: 0 6px 6px 0;
  background: rgba(251, 191, 36, 0.06);
  color: #fde68a;
  font-size: var(--fs-12);
  line-height: 1.6;
}
.collab-zh-pre {
  border-left: 2px solid rgba(251, 191, 36, 0.6);
  border-radius: 0 6px 6px 0;
  background: rgba(251, 191, 36, 0.06);
  color: #fde68a;
}
.collab-output summary,
.collab-blackboard summary {
  color: var(--accent);
  font-size: var(--fs-12);
  cursor: pointer;
}
.collab-output pre,
.collab-summary pre,
.collab-board-entry pre {
  max-height: 260px;
  margin: 7px 0;
  overflow: auto;
  color: var(--t2);
  font-family: inherit;
  font-size: var(--fs-12);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.collab-evidence {
  color: #86efac;
  font-size: var(--fs-12);
  line-height: 1.55;
}
.collab-verdict {
  margin-top: 6px;
  color: #86efac;
  font-size: var(--fs-12);
}
.collab-verdict.invalid,
.collab-error {
  margin-top: 5px;
  color: var(--c-alert);
  font-size: var(--fs-12);
  line-height: 1.5;
}
.collab-conflicts,
.collab-summary {
  padding: 9px 10px;
  border: 1px solid rgba(245, 158, 11, 0.3);
  border-radius: 8px;
  background: rgba(120, 53, 15, 0.09);
}
.collab-conflicts > strong,
.collab-summary > strong {
  color: #fcd34d;
  font-size: var(--fs-12);
}
.collab-conflict {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 6px;
  color: var(--t2);
  font-size: var(--fs-12);
  line-height: 1.5;
}
.collab-conflict em {
  color: #a7f3d0;
  font-style: normal;
}
.collab-summary {
  border-color: rgba(34, 197, 94, 0.28);
  background: rgba(6, 78, 59, 0.09);
}
.collab-summary .desk-btn {
  margin-top: 4px;
}
.collab-blackboard {
  padding: 8px 10px;
  border: 1px solid #293244;
  border-radius: 8px;
}
.collab-board-entry {
  margin-top: 7px;
  padding-top: 7px;
  border-top: 1px solid #232b3a;
}
.collab-board-entry > span {
  color: var(--t2);
  font-size: var(--fs-12);
}
.collab-board-entry pre {
  max-height: 180px;
  margin-bottom: 0;
}
@media (max-width: 980px) {
  .collab-tasks {
    grid-template-columns: 1fr;
  }
  .collab-assignment {
    grid-template-columns: 110px minmax(0, 1fr);
  }
}

/* 责任派活（串行） */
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
  color: var(--t1);
  font-size: 12px;
  outline: none;
}
.work-select:focus {
  border-color: var(--accent);
}
.work-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: var(--t1);
  font-size: 12px;
  outline: none;
}
.work-input:focus {
  border-color: var(--accent);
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
  font-size: var(--fs-12);
}
.work-agent {
  color: var(--accent);
  font-weight: 700;
}
.work-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  background: #1f2937;
  color: var(--t2);
  max-width: 100%;
}
.work-item em {
  color: var(--t2);
  font-style: normal;
  font-size: var(--fs-12);
}
.work-x {
  border: none;
  background: transparent;
  color: var(--c-alert);
  font-size: var(--fs-12);
  cursor: pointer;
  padding: 0 2px;
}
.work-x:hover {
  color: var(--c-alert);
  text-decoration: underline;
}
.work-empty {
  font-size: var(--fs-12);
  color: var(--t3);
}
.desk-input {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid #374151;
  background: #111827;
  color: var(--t1);
  font-size: 12px;
  line-height: 1.6;
  outline: none;
}
.desk-input:focus {
  border-color: var(--accent);
}
.desk-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.desk-result {
  flex: 1;
  font-size: var(--fs-12);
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
