<script setup lang="ts">
/**
 * 需求澄清面板（Grill-Me）· 终极意图理解引擎
 * 置信度 <70 或技术栈判定不了时弹出：AI 不瞎猜，主动问用户要交付形态。
 * 选完把「显式点名短语 + 原始需求」写回 originalRequirement，流水线继续。
 * P3：新增「自由文本」输入（用户可自定义交付形态，不限于 4 预设）+ 分维置信度展示。
 * 关闭即放弃本轮（不进编译流水线，不吞下一次输入）。
 */
import { onBeforeUnmount, onMounted, computed, ref, watch } from "vue";
import { useAgentStore } from "../../stores/agent";
import { useRequirementStore } from "../../stores/requirement";
import { useWebchatStore } from "../../stores/webchat";
import { slotOptions } from "../../utils/intentUnderstanding";

const agent = useAgentStore();
const requirement = useRequirementStore();
const webchat = useWebchatStore();
const freeText = ref("");

// 每次打开时清空自由文本（组件常驻 MainLayout，仅内层 v-if 切换可见性）
watch(
  () => agent.clarifyPending,
  (v) => {
    // 弹窗开合：隐藏/恢复右侧原生 Webview，确保弹窗盖在网页之上
    void webchat.setOverlay(v);
    if (v) freeText.value = "";
  },
);

interface ClarifyOption {
  key: "console" | "gui" | "web" | "mobile";
  icon: string;
  title: string;
  desc: string;
  /** 显式点名短语：命中 detectExplicitLanguage → 置信度 90，语言锁定 */
  phrase: string;
}

const OPTIONS: ClarifyOption[] = [
  {
    key: "console",
    icon: "🖥️",
    title: "控制台 C++",
    desc: "黑框命令行程序 · 算法 / 工具 / 数据处理",
    phrase: "用 C++ 写个控制台程序",
  },
  {
    key: "gui",
    icon: "🪟",
    title: "桌面窗口 GUI",
    desc: "带窗口的桌面应用 · 按钮 / 表单 / 可视化",
    phrase: "用 C++ 写个桌面窗口程序",
  },
  {
    key: "web",
    icon: "🌐",
    title: "网页大屏",
    desc: "H5 网页 · 数据大屏 · 小游戏 · 看板",
    phrase: "用 HTML 写个网页大屏",
  },
  {
    key: "mobile",
    icon: "📱",
    title: "安卓 APK",
    desc: "安卓 App · WebView 打包 · 移动端",
    phrase: "用 HTML 写个安卓 App",
  },
];

/** 主脑推理中途提问 payload（非空 = 泛化 ask_user 面板；空 = 构建前闸门固定 4 形态） */
const ask = computed(() => agent.clarifyPayload);

/** 原始用户需求（弹窗打开时未被改写）——优先读 clarifyText（clarifyGate 存的原文），
 * 为空时回退 originalRequirement（它在 clarifyGate 执行时还没赋值） */
const original = computed(() => agent.clarifyText?.trim() || agent.originalRequirement.trim());

/** P0-1：平台对用户原话的结构化理解（我理解你要…） */
const echo = computed(() => requirement.intentEcho);

/** P0-2：真正缺的槽位；内容缺失优先问内容，而不是交付形态 */
const missing = computed(() => requirement.intentSlots ?? []);
const contentMissing = computed(() => !ask.value && missing.value.includes("content"));
const contentOptions = slotOptions("content");

/** 批次 2 · 当前要问的槽位（agent.clarifySlot），用于渲染 acceptance/excluded/datasource 等新槽选项 */
const clarifySlot = computed(() => agent.clarifySlot);
const extraMissing = computed(
  () => !ask.value && !!clarifySlot.value && ["acceptance", "excluded", "datasource"].includes(clarifySlot.value),
);
const extraOptions = computed(() => (extraMissing.value && clarifySlot.value ? slotOptions(clarifySlot.value) : []));
const extraTitle = computed(() => {
  if (!extraMissing.value || !clarifySlot.value) return "";
  const map: Record<string, string> = {
    acceptance: "怎么算「做对了」？",
    excluded: "有没有明确不要的？",
    datasource: "数据从哪来？",
  };
  return map[clarifySlot.value] ?? "";
});

/** 用户确认「平台理解对了」：不重跑意图，直接按原需求开工 */
function confirmEcho() {
  const t = original.value;
  if (t) agent.resolveClarify(t);
}

/** 只补内容槽位：原始需求 + 具体内容，交付形态沿用已判定结果 */
function chooseContent(opt: { label: string; value: string }) {
  agent.resolveClarify(`${original.value}。具体内容：${opt.value}`);
}

/** 批次 2 · 补新槽（acceptance/excluded/datasource）：原始需求 + 该槽补充说明 */
function chooseExtra(opt: { label: string; value: string }) {
  const tag: Record<string, string> = {
    acceptance: "验收标准",
    excluded: "明确不做",
    datasource: "数据来源",
  };
  const name = tag[clarifySlot.value ?? ""] ?? "补充";
  agent.resolveClarify(`${original.value}。${name}：${opt.value}`);
}

/** 展示的选项：主脑中途提问用后端给的 options，否则回退固定 4 交付形态 */
const options = computed<ClarifyOption[]>(() => {
  const opts = ask.value?.options;
  if (opts?.length) {
    return opts.map((o) => ({
      key: o.key as ClarifyOption["key"],
      icon: "",
      title: o.title,
      desc: o.desc ?? "",
      phrase: o.phrase,
    }));
  }
  return OPTIONS;
});

/** 分维置信度（P3）：哪个维度最弱，澄清就针对哪个维度；主脑中途提问用后端给的 dims */
const dims = computed(() => {
  const ds = ask.value?.dims;
  if (ds?.length) return ds;
  const d = requirement.intentDecision;
  return [
    { label: "语言", val: d?.language_conf ?? 0 },
    { label: "功能域", val: d?.domain_conf ?? 0 },
    { label: "交付形态", val: d?.ui_type_conf ?? 0 },
  ];
});

/** 组装最终需求：显式点名短语 + 原始需求，写回 originalRequirement（构建前闸门用） */
function buildChoice(opt: ClarifyOption): string {
  return `${opt.phrase}，需求：${original.value}`;
}

/** 卡片点选：主脑中途提问直接回传 phrase；构建前闸门仍走「点名短语+原始需求」 */
function choose(opt: ClarifyOption) {
  agent.resolveClarify(ask.value ? opt.phrase : buildChoice(opt));
}

/** P3：用户自由输入交付形态/技术栈，直接作为新需求回写（主脑中途提问则作为答案回传） */
function submitFree() {
  const t = freeText.value.trim();
  if (!t) return;
  agent.resolveClarify(t);
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") agent.cancelClarify();
}

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => document.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <div v-if="agent.clarifyPending" class="mask" @click.self="agent.cancelClarify()">
      <div class="modal" role="dialog" aria-modal="true" aria-label="需求澄清">
        <div class="head">
          <div>
            <h2>{{ ask ? "🤔 主脑需要你定" : contentMissing ? "🤔 先告诉我做什么" : extraMissing ? "🤔 还差一个关键信息" : "🤔 我猜不准，你来定" }}</h2>
            <p v-if="!ask && contentMissing" class="sub">
              置信度
              <b class="conf">{{ requirement.intentDecision?.confidence ?? "?" }} / 100</b>
              —— 交付形态大致有数，但「具体做什么内容」还没说清。AI 不瞎猜，先选一个方向，或在下面直接输入：
            </p>
            <p v-else-if="!ask && extraMissing" class="sub">
              <b class="conf">{{ extraTitle }}</b>
              —— 这一项没定会影响返工。选一个，或直接在下面输入；也可以跳过（右上角关闭）。
            </p>
            <p v-else-if="!ask" class="sub">
              意图置信度
              <b class="conf">{{ requirement.intentDecision?.confidence ?? "?" }} / 100</b>
              （低于 70）—— AI 无法确定你想要的交付形态，为避免「瞎猜」导致编译翻车，请选择：
            </p>
            <p v-else class="sub">{{ ask.question }}</p>
            <p v-if="!ask && agent.clarifyHint" class="hint">{{ agent.clarifyHint }}</p>
            <div class="dims">
              <span
                v-for="d in dims"
                :key="d.label"
                class="dim"
                :class="{ weak: d.val < 70 }"
                :title="`${d.label}维度置信度 ${d.val}（<70 表示该维度不确定）`"
              >
                {{ d.label }} {{ d.val }}
              </span>
            </div>
          </div>
          <button class="close" title="放弃本轮（Esc）" @click="agent.cancelClarify()">×</button>
        </div>

        <div class="req">
          <span class="req-label">{{ ask ? "主脑提问" : "你的需求" }}</span>
          <span class="req-text">{{ ask ? ask.question : (original || "（未识别到文本）") }}</span>
        </div>

        <!-- P0-1：把平台的理解说人话回显出来，理解对了可一键确认 -->
        <div v-if="echo && !ask" class="echo">
          <div class="echo-head">
            <span class="echo-label">我理解你要</span>
            <b class="echo-text">{{ echo.summary }}</b>
            <button v-if="!missing.length" class="echo-ok" @click="confirmEcho">对，就按这个来</button>
          </div>
          <div v-if="echo.assumptions.length" class="echo-assume">
            默认按：{{ echo.assumptions.join("；") }}（不对就在下面改）
          </div>
        </div>

        <!-- P0-2：内容缺失优先问内容；批次2新槽（acceptance/excluded/datasource）问对应项；否则交付形态四选一 -->
        <div v-if="contentMissing" class="grid content-grid">
          <button v-for="opt in contentOptions" :key="opt.label" class="card" @click="chooseContent(opt)">
            <span class="title">{{ opt.label }}</span>
            <span class="desc">{{ opt.desc }}</span>
          </button>
        </div>
        <div v-else-if="extraMissing" class="grid content-grid">
          <button v-for="opt in extraOptions" :key="opt.label" class="card" @click="chooseExtra(opt)">
            <span class="title">{{ opt.label }}</span>
            <span class="desc">{{ opt.desc }}</span>
          </button>
        </div>
        <div v-else class="grid">
          <button
            v-for="opt in options"
            :key="opt.key"
            class="card"
            @click="choose(opt)"
          >
            <span class="icon">{{ opt.icon }}</span>
            <span class="title">{{ opt.title }}</span>
            <span class="desc">{{ opt.desc }}</span>
          </button>
        </div>

        <div class="free">
          <input
            v-model="freeText"
            class="free-input"
            type="text"
            placeholder="或直接输入你想要的（如：用 Python 写个爬虫 / C++ 桌面窗口程序）"
            @keydown.enter="submitFree"
          />
          <button class="free-btn" :disabled="!freeText.trim()" @click="submitFree">就用这个</button>
        </div>

        <p class="foot">
          {{
            ask
              ? "你的选择将直接回传给主脑，继续当前推理。也可自由输入回答；右上角关闭 = 跳过本轮提问。"
              : contentMissing
                ? "选定内容后会带上你原来的需求一起重新理解；交付形态沿用当前判断。也可直接输入完整想法。"
                : "选定后将以「显式点名」回写需求并重跑意图路由（置信度 → 90），语言随之锁定，不会再猜错。也可直接输入你的完整想法（P3 自由文本）。右上角关闭 = 放弃本轮。"
          }}
        </p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.58);
  backdrop-filter: blur(2px);
}
.modal {
  width: 620px;
  max-width: calc(calc(100vw / var(--ui-scale, 1)) - 48px);
  padding: 22px;
  border-radius: 12px;
  border: 1px solid #35373c;
  background: #17181b;
  color: #e8e8e6;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.55);
}
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.head h2 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: 0.3px; }
.sub { margin: 6px 0 0; font-size: 12px; line-height: 1.7; color: #9b9b9b; }
.hint { margin: 6px 0 0; font-size: 12px; line-height: 1.7; color: #ffd479; }
.conf { color: #ffd479; }
.dims { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.dim {
  padding: 2px 8px; border-radius: 6px; font-size: var(--fs-12); color: #a8a8a6;
  background: rgba(255, 255, 255, 0.05); border: 1px solid #2e3036;
}
.dim.weak { color: #ff9d7a; border-color: rgba(255, 122, 61, 0.5); background: rgba(255, 122, 61, 0.08); }
.close {
  width: 28px; height: 28px; border-radius: 6px; cursor: pointer; flex-shrink: 0;
  border: 1px solid #35373c; background: transparent; color: #9b9b9b;
  font-size: 18px; line-height: 1;
}
.close:hover { color: #fff; border-color: var(--accent); }

.req {
  display: flex; align-items: baseline; gap: 10px;
  margin-top: 14px; padding: 10px 12px;
  border-radius: 8px; background: #101114; border: 1px solid #26282d;
}
.req-label {
  flex-shrink: 0; font-size: var(--fs-12); color: #7f7f7f;
  padding: 1px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.05);
}
.req-text { font-size: 12px; line-height: 1.6; color: #c8c8c6; word-break: break-all; }

/* P0-1 理解回显 */
.echo {
  margin-top: 10px; padding: 10px 12px;
  border-radius: 8px;
  background: rgba(64, 158, 255, 0.08);
  border: 1px solid rgba(64, 158, 255, 0.28);
}
.echo-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.echo-label { flex-shrink: 0; font-size: var(--fs-12); color: #7fb3ff; }
.echo-text { flex: 1; min-width: 180px; font-size: 12px; line-height: 1.6; color: var(--t1); word-break: break-all; }
.echo-ok {
  flex-shrink: 0; padding: 4px 10px;
  border-radius: 6px; border: 1px solid rgba(64, 158, 255, 0.5);
  background: rgba(64, 158, 255, 0.16); color: #cfe4ff;
  font-size: var(--fs-12); cursor: pointer;
}
.echo-ok:hover { background: rgba(64, 158, 255, 0.28); }
.echo-assume { margin-top: 6px; font-size: var(--fs-12); line-height: 1.6; color: #ffd479; }

.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 16px;
}
@media (max-width: 520px) {
  .grid { grid-template-columns: 1fr; }
}
.card {
  display: flex; flex-direction: column; align-items: flex-start; gap: 6px;
  padding: 16px; text-align: left;
  border-radius: 10px;
  border: 1px solid #2e3036;
  background: #212327;
  color: #e8e8e6;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, transform 0.15s;
}
.card:hover { border-color: var(--accent); background: #262a31; transform: translateY(-2px); }
.icon { font-size: 26px; line-height: 1; }
.title { font-size: 15px; font-weight: 650; }
.desc { font-size: var(--fs-12); line-height: 1.5; color: #a8a8a6; }

.foot { margin: 16px 0 0; font-size: var(--fs-12); line-height: 1.7; color: #757575; }

.free { display: flex; gap: 8px; margin-top: 14px; }
.free-input {
  flex: 1; min-width: 0; padding: 10px 12px; font-size: 13px; line-height: 1.5;
  border-radius: 8px; border: 1px solid #2e3036; background: #101114; color: #e8e8e6;
}
.free-input::placeholder { color: #6b6b6b; }
.free-input:focus { outline: none; border-color: var(--accent); }
.free-btn {
  flex-shrink: 0; padding: 0 16px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--accent); background: var(--accent); color: #fff; font-size: 13px; font-weight: 600;
}
.free-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.free-btn:not(:disabled):hover { background: #5d7bff; }
</style>
