<script setup lang="ts">
/**
 * SystemMatrix.vue —— WebToExeLhm 数据大屏（System Matrix · 智能体中枢态势）
 * 由 SettingsView 顶部的赛博朋克流光按钮唤起，v-model:visible 控制显隐。
 *
 * 数据来源（三层，零手填）：
 *   1. `src/data/qa-stats.json` —— `scripts/gen-qa-stats.mjs` 构建前从代码与 git 实测：
 *      Rust/前端测试数、IPC 命令、主脑工具、技能/智能体/专家实数、Git 提交/近 14 天节奏/tags 时间线。
 *   2. 运行时 store —— 记忆事件数（memory store，localStorage 实时）。
 *   3. 运行时 IPC —— 嵌入模型是否配置（brain.json）→ 记忆召回链路各级状态。
 * 代码一变、git 一动、记忆一沉淀，大屏打开即是最新。
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import qaStats from "../data/qa-stats.json";
import { api } from "../api/invoke";
import { useMemoryStore } from "../stores/memory";

const props = defineProps<{ visible: boolean; version?: string }>();
const emit = defineEmits<{
  (e: "update:visible", v: boolean): void;
  (e: "check-update"): void;
}>();

const show = computed({
  get: () => props.visible,
  set: (v: boolean) => emit("update:visible", v),
});
function close() {
  show.value = false;
}
function onCheckUpdate() {
  emit("check-update");
}

/* ---------------- 构建指纹（自证包内容：提交 / 编译参数 / 签名 keyid） ---------------- */
type BuildInfoLite = Awaited<ReturnType<typeof api.buildInfoGet>>;
const buildInfo = ref<BuildInfoLite | null>(null);
watch(
  () => props.visible,
  (v) => {
    if (v && !buildInfo.value) {
      api
        .buildInfoGet()
        .then((b) => (buildInfo.value = b))
        .catch(() => {});
    }
  },
  { immediate: true },
);
const buildShort = computed(() => {
  const b = buildInfo.value;
  if (!b) return "";
  const params = b.codegenUnits === "manifest" ? "默认配置" : `cgu=${b.codegenUnits}`;
  return `${b.sha}${b.dirty === "dirty" ? "*" : ""} · ${params}`;
});
const buildTip = computed(() => {
  const b = buildInfo.value;
  if (!b) return "读取构建指纹…";
  const at = b.builtAt ? new Date(b.builtAt * 1000).toLocaleString("zh-CN") : "未知";
  return `提交 ${b.sha}（${b.dirty}）\n构建 ${at}\nprofile=${b.profile} · jobs=${b.jobs} · codegen-units=${b.codegenUnits}\n${b.rustc}\n签名 keyid ${b.keyId}\n（点击复制）`;
});
function copyBuild() {
  const b = buildInfo.value;
  if (!b) return;
  const text = `WebToExeLhm ${b.version} · ${b.sha}${b.dirty === "dirty" ? "*" : ""} · ${b.profile} · cgu=${b.codegenUnits} · jobs=${b.jobs} · ${b.rustc} · keyid=${b.keyId}`;
  navigator.clipboard?.writeText(text).catch(() => {});
}

/* ---------------- 工具 ---------------- */
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const wan = (n: number) => (n / 10000).toFixed(1);

/* ---------------- 数字滚动（打开大屏时从 0 滚到目标值） ---------------- */
const progress = ref(0);
let raf = 0;
function animateCount() {
  cancelAnimationFrame(raf);
  const t0 = performance.now();
  const dur = 1300;
  const tick = (t: number) => {
    const p = Math.min(1, (t - t0) / dur);
    progress.value = 1 - Math.pow(1 - p, 3);
    if (p < 1) raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
}
onBeforeUnmount(() => cancelAnimationFrame(raf));

/* ---------------- 实时时钟 ---------------- */
const clock = ref("");
let timer = 0;
function tickClock() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  clock.value = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
tickClock();
timer = window.setInterval(tickClock, 1000);
onBeforeUnmount(() => window.clearInterval(timer));

/* ---------------- 核心指标（构建时统计） ---------------- */
const testTotal = qaStats.rustTests + qaStats.frontendTests;
const skillTotal = qaStats.builtinSkills + qaStats.gamedevSkills;

const heroes = computed(() => [
  {
    k: "自动化测试",
    v: testTotal * progress.value,
    unit: "项",
    tag: `${fmt(qaStats.rustTests)} Rust + ${fmt(qaStats.frontendTests)} 前端 · ${qaStats.specFiles} spec`,
    accent: "#00f3ff",
  },
  {
    k: "代码规模",
    v: qaStats.codeLines * progress.value,
    unit: "行",
    tag: `前端 ${fmt(qaStats.frontendLines)} · Rust ${fmt(qaStats.rustLines)}（${qaStats.rustFiles} 个 rs）`,
    accent: "#38bdf8",
  },
  {
    k: "Git 提交",
    v: qaStats.gitCommits * progress.value,
    unit: "次",
    tag: `近 7 天 ${qaStats.commitsLast7d} · 今日 ${qaStats.commitsToday}`,
    accent: "#34f5c5",
  },
  {
    k: "技能生态",
    v: skillTotal * progress.value,
    unit: "个",
    tag: `内置 ${qaStats.builtinSkills}（v${qaStats.builtinSkillVersion}）+ 游戏 ${qaStats.gamedevSkills}`,
    accent: "#e879f9",
  },
  {
    k: "IPC 命令",
    v: qaStats.ipcCommands * progress.value,
    unit: "条",
    tag: "generate_handler 注册 · 去重计数",
    accent: "#00f3ff",
  },
  {
    k: "主脑工具",
    v: qaStats.toolCount * progress.value,
    unit: "个",
    tag: `toolRegistry 实数 · ${qaStats.stores} 个 store · ${qaStats.components} 个组件`,
    accent: "#fbbf24",
  },
]);

/* ---------------- 环形仪表（比例口径，全部可从统计复算） ---------------- */
interface Ring {
  k: string;
  /** 0~1 */
  ratio: number;
  v: string;
  unit: string;
  d: string;
  color: string;
}
const density = (testTotal / Math.max(1, qaStats.codeLines)) * 1000;
const rings = computed<Ring[]>(() => [
  {
    k: "测试密度",
    ratio: Math.min(1, density / 25),
    v: density.toFixed(1),
    unit: "项 / 千行",
    d: "自动化测试 ÷ 代码行数",
    color: "#00f3ff",
  },
  {
    k: "前端测试占比",
    ratio: qaStats.frontendTests / Math.max(1, testTotal),
    v: Math.round((qaStats.frontendTests / Math.max(1, testTotal)) * 100).toString(),
    unit: "%",
    d: `${fmt(qaStats.frontendTests)} / ${fmt(testTotal)}`,
    color: "#38bdf8",
  },
  {
    k: "近 7 天活跃度",
    ratio: qaStats.commitsLast7d / Math.max(1, qaStats.gitCommits),
    v: String(qaStats.commitsLast7d),
    unit: "次提交",
    d: `占全部 ${qaStats.gitCommits} 次的 ${Math.round((qaStats.commitsLast7d / Math.max(1, qaStats.gitCommits)) * 100)}%`,
    color: "#34f5c5",
  },
  {
    k: "技能生态构成",
    ratio: qaStats.builtinSkills / Math.max(1, skillTotal),
    v: String(qaStats.builtinSkills),
    unit: "内置",
    d: `游戏开发 ${qaStats.gamedevSkills} 个占 ${Math.round((qaStats.gamedevSkills / Math.max(1, skillTotal)) * 100)}%`,
    color: "#e879f9",
  },
]);
/** SVG 圆环周长（r=42） */
const CIRC = 2 * Math.PI * 42;
const ringOffset = (r: number) => CIRC * (1 - r);

/* ---------------- 近 14 天提交节奏（柱图） ---------------- */
const daily = qaStats.dailyCommits as { date: string; n: number }[];
const dailyMax = Math.max(1, ...daily.map((d) => d.n));
const dailyAvg = Math.round(daily.reduce((a, d) => a + d.n, 0) / Math.max(1, daily.length));
const peak = daily.reduce((a, d) => (d.n > a.n ? d : a), daily[0] ?? { date: "", n: 0 });

/* ---------------- 最近提交（实时脉搏） ---------------- */
const recent = (qaStats.recentCommits ?? []) as { hash: string; date: string; subject: string }[];

/* ---------------- 智能体中枢（代码实数） ---------------- */
const layers = ["L0", "L1", "L2", "L3", "L4"].slice(0, qaStats.agentLayers);
const matrix = computed(() => [
  { k: "内置智能体", v: String(qaStats.agents), d: "agent_registry.json 常驻岗位" },
  { k: "领域专家", v: String(qaStats.experts), d: `experts.rs 按需召唤 · ${qaStats.expertTeams} 个内置团队` },
  { k: "决策层", v: String(qaStats.agentLayers), d: layers.join(" → ") },
  { k: "内置技能", v: String(qaStats.builtinSkills), d: `skills.rs BUILTIN_SKILLS · v${qaStats.builtinSkillVersion}` },
  { k: "游戏技能包", v: String(qaStats.gamedevSkills), d: "resources/gamedev SKILL.md" },
  { k: "MCP 预设", v: String(qaStats.mcpPresets), d: "内置 · 一键挂载 + 自定义外部注册" },
  { k: "网关接口", v: String(qaStats.gatewayRoutes), d: "router.rs .route() 实数" },
  { k: "API 模块", v: String(qaStats.apiModules), d: "src/api 下的 ts 模块" },
]);

/* ---------------- V9.2 工程闭环（与当前代码能力同步） ---------------- */
const capabilities = [
  { k: "内嵌系统终端", d: "项目根目录真实 Shell · 独立会话管理" },
  { k: "逐块 Diff 审查", d: "按 hunk 接受 / 拒绝 · 未接受不落盘" },
  { k: "Python 离线回退", d: "内置 wheel 私有释放 · 联网失败仍可构建" },
  { k: "APK 签名验签", d: "v1 回退 · apksigner v1+v2 实测校验" },
  { k: "语义代码索引", d: "BM25 代码块 · 持久缓存 · 增量重建" },
  { k: "并行只读子代理", d: "有界并行 · 顺序聚合 · 单项失败隔离" },
  { k: "插件验签与权限", d: "minisign · 方法门 · 环境与数据目录白名单" },
  { k: "OpenMotion 可选", d: "显式接入才启用 · 核心默认不启动视频服务" },
];

/* ---------------- 记忆系统（运行时实时，不写死） ---------------- */
const memory = useMemoryStore();
const embeddingModel = ref("");
async function loadRuntime() {
  try {
    const cfg = await api.getBrainConfig();
    embeddingModel.value = (cfg.embeddingModel ?? "").trim();
  } catch {
    embeddingModel.value = "";
  }
}
// watch 必须放在 embeddingModel 声明之后：immediate 在 setup 期同步触发，
// 放在声明前会 TDZ ReferenceError，首渲染整面板崩溃（体检 #1）。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      progress.value = 0;
      animateCount();
      void loadRuntime();
    }
  },
  { immediate: true },
);
const memKinds: { k: string; label: string; color: string }[] = [
  { k: "issue", label: "失败", color: "#f472b6" },
  { k: "fix", label: "修复", color: "#34f5c5" },
  { k: "decision", label: "决策", color: "#38bdf8" },
  { k: "conclusion", label: "结论", color: "#e879f9" },
  { k: "attempt", label: "做法", color: "#fbbf24" },
  { k: "note", label: "备注", color: "#94a3b8" },
];
const memTotal = computed(() => memory.events.length);
const memCounts = computed(() =>
  memKinds.map((m) => ({ ...m, n: memory.events.filter((e) => e.kind === m.k).length })),
);
const memMax = computed(() => Math.max(1, ...memCounts.value.map((m) => m.n)));
/** 召回链路：三级降级，每级都有真实落点 */
const recallChain = computed(() => [
  {
    t: "① 向量召回",
    d: "余弦相似度 top-k · 复用 API 通道 /embeddings",
    on: !!embeddingModel.value,
    state: embeddingModel.value ? embeddingModel.value : "未配置嵌入模型",
  },
  { t: "② BM25 + 语义重排", d: "免费模型池 LLM 重排 · 候选 ≤3 直返", on: true, state: "就绪" },
  { t: "③ 兜底语义召回", d: "零命中时最近 20 条交 LLM 判定", on: true, state: "就绪" },
]);

/* ---------------- 版本时间线（git tags 自动生成） ---------------- */
const tags = (qaStats.tags ?? []) as { tag: string; date: string; subject: string; untagged?: boolean }[];

/* ---------------- 安全四阵地（口诀） ---------------- */
const fortresses = [
  { t: "主脑不乱说", d: "提示词护栏：禁删 / 禁格式化 / 禁改系统配置，用户要求必须回复「无法执行」", color: "#00f3ff" },
  { t: "Rust 不乱跑", d: "高危工具黑名单 + 进程看门狗 + 插件 minisign 验签与权限白名单", color: "#22d3ee" },
  { t: "前端不乱点", d: "22 类 Prompt 注入检测 + 插件风险标红 + Token 用量看板双进度条", color: "#e879f9" },
  { t: "网关不乱给", d: "动态 Token 鉴权 401 + 每日配额 429 + CORS 白名单 + 渠道级熔断", color: "#f472b6" },
];
</script>

<template>
  <Transition name="matrix">
    <div v-if="show" class="mx-mask" @click.self="close" @keydown.esc="close" tabindex="-1">
      <div class="mx-bg" aria-hidden="true">
        <div class="mx-grid"></div>
        <div class="mx-scan"></div>
        <div class="mx-orb mx-orb-a"></div>
        <div class="mx-orb mx-orb-b"></div>
      </div>
      <div class="mx-stage">
        <!-- 顶部 -->
        <header class="mx-head">
          <div class="mx-head-left">
            <span class="mx-bolt">⚡</span>
            <div>
              <div class="mx-title">SYSTEM MATRIX</div>
              <div class="mx-sub">智能体中枢态势 · 统计于 {{ qaStats.generatedAt }}（代码 / git / 记忆实测，零手填）</div>
            </div>
          </div>
          <div class="mx-head-right">
            <span class="mx-live"><i></i>LIVE {{ clock }}</span>
            <span class="mx-badge">V{{ (version ?? "—").replace(/\.0$/, "") }}</span>
            <!-- 构建指纹：点一下复制，用于核对「这个包是哪个提交、什么参数编的」 -->
            <span v-if="buildShort" class="mx-badge" style="cursor: pointer" :title="buildTip" @click="copyBuild">{{ buildShort }}</span>
            <button class="mx-close" @click="close" title="关闭大屏">✕</button>
          </div>
        </header>

        <main class="mx-body">
          <!-- 核心指标 -->
          <section class="mx-heroes">
            <div v-for="h in heroes" :key="h.k" class="hero" :style="{ '--ac': h.accent }">
              <div class="hero-k">{{ h.k }}</div>
              <div class="hero-v">{{ fmt(h.v) }}<span class="hero-unit">{{ h.unit }}</span></div>
              <div class="hero-tag">{{ h.tag }}</div>
              <div class="hero-bar"><i :style="{ width: `${progress * 100}%` }"></i></div>
            </div>
          </section>

          <!-- 环形仪表 + 提交节奏 -->
          <section class="mx-cols" style="grid-template-columns: 1.1fr 1fr">
            <div class="mx-panel">
              <div class="mx-panel-title">◉ 态势仪表 · 比例口径</div>
              <div class="rings">
                <div v-for="r in rings" :key="r.k" class="ring" :style="{ '--rc': r.color }">
                  <svg viewBox="0 0 100 100" class="ring-svg">
                    <circle cx="50" cy="50" r="42" class="ring-track" />
                    <circle
                      cx="50"
                      cy="50"
                      r="42"
                      class="ring-val"
                      :stroke="r.color"
                      :stroke-dasharray="CIRC"
                      :stroke-dashoffset="CIRC - CIRC * r.ratio * progress"
                    />
                  </svg>
                  <div class="ring-center">
                    <b>{{ r.v }}</b>
                    <span>{{ r.unit }}</span>
                  </div>
                  <div class="ring-k">{{ r.k }}</div>
                  <div class="ring-d">{{ r.d }}</div>
                </div>
              </div>
            </div>
            <div class="mx-panel">
              <div class="mx-panel-title">
                ◉ 提交节奏 · 近 14 天
                <span class="mx-chip">日均 {{ dailyAvg }}</span>
                <span class="mx-chip hot">峰值 {{ peak.date }} · {{ peak.n }}</span>
              </div>
              <div class="bars">
                <div v-for="d in daily" :key="d.date" class="bar" :title="`${d.date} · ${d.n} 次`">
                  <div class="bar-n">{{ d.n }}</div>
                  <div class="bar-track">
                    <i :style="{ height: `${(d.n / dailyMax) * 100 * (0.3 + 0.7 * progress)}%` }"></i>
                  </div>
                  <div class="bar-d">{{ d.date }}</div>
                </div>
              </div>
            </div>
          </section>

          <!-- 实时脉搏 + 智能体中枢 -->
          <section class="mx-cols" style="grid-template-columns: 1fr 1.2fr">
            <div class="mx-panel">
              <div class="mx-panel-title">◉ 实时脉搏 · 最近 {{ recent.length }} 次提交</div>
              <div class="pulse">
                <div v-for="(c, i) in recent" :key="c.hash" class="pulse-item" :style="{ '--i': i }">
                  <span class="pulse-hash">{{ c.hash }}</span>
                  <span class="pulse-date">{{ c.date }}</span>
                  <span class="pulse-subj">{{ c.subject }}</span>
                </div>
              </div>
            </div>
            <div class="mx-panel">
              <div class="mx-panel-title">◉ 智能体中枢 · 架构态势（代码实数）</div>
              <div class="matrix-grid">
                <div v-for="m in matrix" :key="m.k" class="mx-cell">
                  <div class="mx-cell-v">{{ m.v }}</div>
                  <div class="mx-cell-k">{{ m.k }}</div>
                  <div class="mx-cell-d">{{ m.d }}</div>
                </div>
              </div>
            </div>
          </section>

          <!-- V9.2 工程闭环 · 与本轮实际代码能力同步 -->
          <section class="mx-panel">
            <div class="mx-panel-title">◉ V9.2 工程闭环 · 已实现能力</div>
            <div class="cap-grid">
              <div v-for="c in capabilities" :key="c.k" class="cap-item">
                <div class="cap-k">{{ c.k }}</div>
                <div class="cap-d">{{ c.d }}</div>
              </div>
            </div>
          </section>

          <!-- 记忆系统 · 运行时实时 -->
          <section class="mx-panel">
            <div class="mx-panel-title">
              ◉ 记忆系统 · 运行时实时
              <span class="mx-chip">事件 {{ memTotal }}</span>
              <span class="mx-chip">项目隔离 proj.&lt;hash&gt;</span>
            </div>
            <div class="mem">
              <div class="mem-kinds">
                <div v-for="m in memCounts" :key="m.k" class="mem-kind" :style="{ '--mc': m.color }">
                  <div class="mem-kind-head">
                    <span>{{ m.label }}</span>
                    <b>{{ m.n }}</b>
                  </div>
                  <div class="mem-track"><i :style="{ width: `${(m.n / memMax) * 100}%` }"></i></div>
                </div>
              </div>
              <div class="mem-chain">
                <div class="mem-chain-title">执行前召回链路 · 三级降级（只告警不阻断）</div>
                <div v-for="c in recallChain" :key="c.t" class="chain-item" :class="{ on: c.on }">
                  <span class="chain-dot"></span>
                  <div class="chain-body">
                    <div class="chain-t">{{ c.t }}<em>{{ c.state }}</em></div>
                    <div class="chain-d">{{ c.d }}</div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- 安全四阵地 + 版本时间线 -->
          <section class="mx-cols">
            <div class="mx-panel">
              <div class="mx-panel-title">🛡 安全防御 · 四阵地</div>
              <div class="fort">
                <div v-for="f in fortresses" :key="f.t" class="fort-item" :style="{ '--fc': f.color }">
                  <div class="fort-dot"></div>
                  <div class="fort-body">
                    <div class="fort-t">{{ f.t }}</div>
                    <div class="fort-d">{{ f.d }}</div>
                  </div>
                </div>
              </div>
            </div>
            <div class="mx-panel">
              <div class="mx-panel-title">📈 版本时间线 · git tags 自动生成</div>
              <div class="tl">
                <div v-for="t in tags" :key="t.tag" class="tl-item" :class="{ cur: t.tag === `v${version ?? ''}`, untagged: t.untagged }">
                  <div class="tl-ver">{{ t.tag }}</div>
                  <div class="tl-body">
                    <div class="tl-date">{{ t.date }}<span v-if="t.untagged" class="mx-chip hot" style="margin-left:8px">未打 tag</span></div>
                    <div class="tl-d">{{ t.subject }}</div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </main>

        <footer class="mx-foot">
          <span class="mx-credit">Crafted by liuhongming88 · 数据源：gen-qa-stats.mjs（构建前自动刷新）</span>
          <button class="mx-update" @click="onCheckUpdate">🔄 检查更新</button>
        </footer>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.mx-mask {
  position: fixed; inset: 0; z-index: 9999;
  display: flex; align-items: center; justify-content: center;
  background: rgba(3, 5, 10, 0.9);
  backdrop-filter: blur(6px);
  padding: 20px;
  overflow: hidden;
}
/* 背景层：网格 + 扫描线 + 两个光球 */
.mx-bg { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
.mx-grid {
  position: absolute; inset: 0;
  background-image:
    linear-gradient(rgba(0, 243, 255, 0.07) 1px, transparent 1px),
    linear-gradient(90deg, rgba(0, 243, 255, 0.07) 1px, transparent 1px);
  background-size: 48px 48px;
  mask-image: radial-gradient(ellipse at center, #000 30%, transparent 75%);
  animation: mxGridDrift 18s linear infinite;
}
.mx-scan {
  position: absolute; left: 0; right: 0; height: 140px;
  background: linear-gradient(180deg, transparent, rgba(0, 243, 255, 0.06), transparent);
  animation: mxScan 7s linear infinite;
}
.mx-orb { position: absolute; border-radius: 50%; filter: blur(90px); opacity: 0.35; }
.mx-orb-a { width: 520px; height: 520px; left: -160px; top: -180px; background: #0ea5e9; animation: mxOrb 11s ease-in-out infinite; }
.mx-orb-b { width: 460px; height: 460px; right: -140px; bottom: -200px; background: #a21caf; animation: mxOrb 13s ease-in-out infinite reverse; }

.mx-stage {
  position: relative;
  width: min(1180px, calc(96vw / var(--ui-scale, 1))); max-height: calc(92vh / var(--ui-scale, 1)); overflow: auto;
  border: 1px solid rgba(0, 243, 255, 0.35);
  border-radius: 16px;
  background: linear-gradient(180deg, rgba(9, 12, 20, 0.96), rgba(6, 8, 14, 0.97));
  box-shadow: 0 0 60px rgba(0, 243, 255, 0.22), inset 0 0 80px rgba(0, 243, 255, 0.04);
  color: #d8f8ff;
}
.mx-stage::-webkit-scrollbar { width: 8px; }
.mx-stage::-webkit-scrollbar-thumb { background: rgba(0, 243, 255, 0.3); border-radius: 8px; }

/* ===== 头部 ===== */
.mx-head {
  position: sticky; top: 0; z-index: 2;
  display: flex; align-items: center; justify-content: space-between;
  padding: 14px 22px;
  border-bottom: 1px solid rgba(0, 243, 255, 0.2);
  background: linear-gradient(90deg, rgba(0, 243, 255, 0.1), rgba(232, 121, 249, 0.07));
  backdrop-filter: blur(10px);
}
.mx-head-left { display: flex; align-items: center; gap: 12px; }
.mx-bolt { font-size: 22px; filter: drop-shadow(0 0 8px rgba(0, 243, 255, 0.9)); animation: mxPulse 2s ease-in-out infinite; }
.mx-title {
  font-size: 18px; font-weight: 800; letter-spacing: 3px;
  background: linear-gradient(90deg, var(--accent), var(--accent));
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.mx-sub { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.6); letter-spacing: 0.5px; margin-top: 2px; }
.mx-head-right { display: flex; align-items: center; gap: 12px; }
.mx-live {
  display: inline-flex; align-items: center; gap: 6px;
  font-family: Consolas, monospace; font-size: 12px; color: var(--accent);
  border: 1px solid rgba(52, 245, 197, 0.4); border-radius: 8px; padding: 4px 10px;
  background: rgba(52, 245, 197, 0.06);
}
.mx-live i { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: mxPulse 1.2s ease-in-out infinite; }
.mx-badge {
  font-family: Consolas, monospace; font-size: 12px; color: var(--accent);
  border: 1px solid rgba(0, 243, 255, 0.4); border-radius: 8px; padding: 4px 10px; background: rgba(0, 243, 255, 0.08);
}
.mx-close {
  width: 30px; height: 30px; border-radius: 8px; cursor: pointer;
  border: 1px solid rgba(0, 243, 255, 0.3); background: transparent; color: var(--accent); font-size: 14px; transition: all 0.18s;
}
.mx-close:hover { background: rgba(0, 243, 255, 0.15); box-shadow: 0 0 12px rgba(0, 243, 255, 0.4); }

/* ===== 主体 ===== */
.mx-body { padding: 18px 22px; display: flex; flex-direction: column; gap: 16px; }
.mx-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.mx-panel {
  padding: 14px 16px; border: 1px solid rgba(0, 243, 255, 0.16); border-radius: 16px;
  background: rgba(10, 14, 22, 0.72);
}
.mx-panel-title { font-size: 12px; font-weight: 700; letter-spacing: 1px; color: #9beef7; margin-bottom: 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.mx-chip {
  font-size: 10px; letter-spacing: 0; font-weight: 600; color: #9beef7;
  border: 1px solid rgba(0, 243, 255, 0.3); border-radius: 999px; padding: 2px 8px; background: rgba(0, 243, 255, 0.06);
}
.mx-chip.hot { color: var(--accent); border-color: rgba(232, 121, 249, 0.4); background: rgba(232, 121, 249, 0.08); }

/* 核心指标 */
.mx-heroes { display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px; }
.hero {
  position: relative; padding: 14px 14px 12px; overflow: hidden;
  border: 1px solid rgba(0, 243, 255, 0.18); border-radius: 16px;
  background: linear-gradient(160deg, rgba(0, 243, 255, 0.05), rgba(10, 12, 18, 0.6));
  transition: border-color 0.18s, transform 0.18s, box-shadow 0.18s;
}
.hero::after {
  content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px;
  background: var(--ac); opacity: 0.9;
}
.hero:hover { border-color: var(--ac); transform: translateY(-3px); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4), 0 0 18px color-mix(in srgb, var(--ac) 25%, transparent); }
.hero-k { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.65); letter-spacing: 0.5px; }
.hero-v { font-size: 26px; font-weight: 800; color: var(--ac); margin: 4px 0 2px; font-family: Consolas, monospace; line-height: 1.1; text-shadow: 0 0 18px color-mix(in srgb, var(--ac) 45%, transparent); }
.hero-unit { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.5); font-weight: 400; margin-left: 4px; }
.hero-tag { font-size: 10px; color: rgba(216, 248, 255, 0.45); min-height: 26px; line-height: 1.3; }
.hero-bar { height: 3px; border-radius: 999px; background: rgba(0, 243, 255, 0.08); margin-top: 6px; overflow: hidden; }
.hero-bar i { display: block; height: 100%; background: var(--ac); box-shadow: 0 0 8px var(--ac); transition: width 0.2s linear; }

/* 环形仪表 */
.rings { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
.ring { position: relative; padding: 8px 6px; text-align: center; border-radius: 16px; border: 1px solid rgba(0, 243, 255, 0.1); background: rgba(0, 243, 255, 0.02); }
.ring-svg { width: 92px; height: 92px; transform: rotate(-90deg); }
.ring-track { fill: none; stroke: rgba(0, 243, 255, 0.12); stroke-width: 8; }
.ring-val { fill: none; stroke-width: 8; stroke-linecap: round; filter: drop-shadow(0 0 6px currentColor); transition: stroke-dashoffset 0.2s linear; }
.ring-center { position: absolute; left: 50%; top: 54px; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center; }
.ring-center b { font-family: Consolas, monospace; font-size: 18px; font-weight: 800; color: var(--rc); }
.ring-center span { font-size: 9px; color: rgba(216, 248, 255, 0.5); }
.ring-k { font-size: var(--fs-12); font-weight: 700; color: #9beef7; margin-top: 4px; }
.ring-d { font-size: 10px; color: rgba(216, 248, 255, 0.45); }

/* 柱图 */
.bars { display: flex; align-items: flex-end; gap: 6px; height: 150px; padding: 4px 2px 0; }
.bar { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; gap: 4px; }
.bar-n { font-size: 10px; font-family: Consolas, monospace; color: rgba(0, 243, 255, 0.7); }
.bar-track { width: 100%; height: 100px; display: flex; align-items: flex-end; border-radius: 8px; background: rgba(0, 243, 255, 0.05); overflow: hidden; }
.bar-track i { display: block; width: 100%; background: linear-gradient(180deg, var(--accent), rgba(0, 243, 255, 0.25)); box-shadow: 0 0 10px rgba(0, 243, 255, 0.4); transition: height 0.2s linear; }
.bar:hover .bar-track i { background: linear-gradient(180deg, var(--accent), rgba(232, 121, 249, 0.3)); }
.bar-d { font-size: 9px; font-family: Consolas, monospace; color: rgba(216, 248, 255, 0.4); }

/* 实时脉搏 */
.pulse { display: flex; flex-direction: column; gap: 6px; max-height: 230px; overflow: auto; }
.pulse-item {
  display: grid; grid-template-columns: 64px 70px 1fr; gap: 10px; align-items: center;
  padding: 6px 10px; border-radius: 8px; background: rgba(0, 243, 255, 0.03);
  border-left: 2px solid rgba(0, 243, 255, 0.4);
  animation: mxFadeIn 0.5s ease both; animation-delay: calc(var(--i) * 60ms);
}
.pulse-item:hover { background: rgba(0, 243, 255, 0.08); }
.pulse-hash { font-family: Consolas, monospace; font-size: var(--fs-12); color: var(--accent); }
.pulse-date { font-family: Consolas, monospace; font-size: var(--fs-12); color: rgba(0, 243, 255, 0.5); }
.pulse-subj { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.8); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 架构矩阵 */
.matrix-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.mx-cell {
  padding: 10px; border-radius: 16px; border: 1px solid rgba(0, 243, 255, 0.12);
  background: linear-gradient(160deg, rgba(0, 243, 255, 0.04), rgba(10, 12, 18, 0.5));
  transition: border-color 0.18s, transform 0.18s;
}
.mx-cell:hover { border-color: rgba(0, 243, 255, 0.55); transform: translateY(-2px); }
.mx-cell-v { font-family: Consolas, monospace; font-size: 20px; font-weight: 800; color: var(--accent); line-height: 1.1; }
.mx-cell-k { font-size: var(--fs-12); font-weight: 700; color: #9beef7; margin-top: 3px; }
.mx-cell-d { font-size: 10px; color: rgba(216, 248, 255, 0.45); margin-top: 2px; line-height: 1.4; }

/* V9.2 工程闭环 */
.cap-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.cap-item {
  min-width: 0; padding: 10px 12px; border-radius: 10px;
  border: 1px solid rgba(0, 243, 255, 0.12);
  background: linear-gradient(160deg, rgba(0, 243, 255, 0.04), rgba(10, 12, 18, 0.5));
}
.cap-k { color: #9beef7; font-size: var(--fs-12); font-weight: 700; }
.cap-d { margin-top: 4px; color: rgba(216, 248, 255, 0.55); font-size: 10px; line-height: 1.5; }

/* 记忆系统 */
.mem { display: grid; grid-template-columns: 1fr 1.1fr; gap: 16px; }
.mem-kinds { display: flex; flex-direction: column; gap: 8px; }
.mem-kind-head { display: flex; justify-content: space-between; font-size: var(--fs-12); color: #9beef7; }
.mem-kind-head b { font-family: Consolas, monospace; color: var(--mc); }
.mem-track { height: 6px; border-radius: 999px; background: rgba(0, 243, 255, 0.07); margin-top: 3px; overflow: hidden; }
.mem-track i { display: block; height: 100%; background: var(--mc); box-shadow: 0 0 8px var(--mc); transition: width 0.4s ease; }
.mem-chain-title { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.6); margin-bottom: 8px; }
.chain-item { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border-radius: 8px; margin-bottom: 6px; background: rgba(0, 243, 255, 0.02); opacity: 0.55; }
.chain-item.on { opacity: 1; background: rgba(0, 243, 255, 0.05); }
.chain-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 5px; background: rgba(216, 248, 255, 0.3); flex-shrink: 0; }
.chain-item.on .chain-dot { background: var(--accent); box-shadow: 0 0 8px var(--accent); }
.chain-t { font-size: var(--fs-13); font-weight: 700; color: #9beef7; display: flex; align-items: center; gap: 8px; }
.chain-t em { font-style: normal; font-size: 10px; font-weight: 600; padding: 1px 7px; border-radius: 999px; border: 1px solid rgba(52, 245, 197, 0.4); color: var(--accent); background: rgba(52, 245, 197, 0.08); }
.chain-item:not(.on) .chain-t em { border-color: rgba(251, 191, 36, 0.4); color: #fbbf24; background: rgba(251, 191, 36, 0.08); }
.chain-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.55); margin-top: 2px; }

/* 四阵地 */
.fort { display: flex; flex-direction: column; gap: 10px; }
.fort-item { display: flex; gap: 10px; align-items: flex-start; }
.fort-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 4px; flex-shrink: 0; background: var(--fc); box-shadow: 0 0 8px var(--fc); }
.fort-t { font-size: var(--fs-13); font-weight: 700; color: var(--fc); }
.fort-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.6); line-height: 1.5; margin-top: 2px; }

/* 时间线 */
.tl { display: flex; flex-direction: column; gap: 6px; }
.tl-item { display: flex; gap: 12px; padding: 6px 10px; border-radius: 8px; }
.tl-item.cur { background: rgba(0, 243, 255, 0.08); border: 1px solid rgba(0, 243, 255, 0.3); }
.tl-ver {
  font-family: Consolas, monospace; font-size: var(--fs-12); color: var(--accent);
  border: 1px solid rgba(0, 243, 255, 0.3); border-radius: 6px; padding: 2px 8px; white-space: nowrap; align-self: flex-start;
}
.tl-item.cur .tl-ver { background: rgba(0, 243, 255, 0.15); }
.tl-date { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.5); font-family: Consolas, monospace; }
.tl-d { font-size: var(--fs-12); color: rgba(216, 248, 255, 0.65); margin-top: 2px; line-height: 1.5; }

/* ===== 底部 ===== */
.mx-foot {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 22px; border-top: 1px solid rgba(0, 243, 255, 0.18);
}
.mx-credit { font-size: var(--fs-12); color: rgba(0, 243, 255, 0.45); font-family: Consolas, monospace; }
.mx-update {
  font-size: 12px; color: var(--accent); cursor: pointer;
  border: 1px solid rgba(0, 243, 255, 0.35); border-radius: 8px; padding: 6px 14px;
  background: rgba(0, 243, 255, 0.08); transition: all 0.18s;
}
.mx-update:hover { background: rgba(0, 243, 255, 0.18); box-shadow: 0 0 12px rgba(0, 243, 255, 0.4); }

/* 过渡 */
.matrix-enter-active, .matrix-leave-active { transition: opacity 0.22s ease, transform 0.22s ease; }
.matrix-enter-from, .matrix-leave-to { opacity: 0; transform: scale(0.96); }

@keyframes mxPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
@keyframes mxScan { 0% { transform: translateY(-140px); } 100% { transform: translateY(100vh); } }
@keyframes mxGridDrift { 0% { background-position: 0 0; } 100% { background-position: 48px 48px; } }
@keyframes mxOrb { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(40px, 30px); } }
@keyframes mxFadeIn { from { opacity: 0; transform: translateX(-6px); } to { opacity: 1; transform: none; } }

@media (max-width: 900px) {
  .mx-heroes { grid-template-columns: repeat(3, 1fr); }
  .mx-cols { grid-template-columns: 1fr !important; }
  .rings { grid-template-columns: repeat(2, 1fr); }
  .mem { grid-template-columns: 1fr; }
  .matrix-grid, .cap-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (prefers-reduced-motion: reduce) {
  .mx-grid, .mx-scan, .mx-orb, .mx-bolt, .mx-live i, .pulse-item { animation: none; }
}
</style>
