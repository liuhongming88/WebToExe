<script setup lang="ts">
// 需求理解卡：发送前把「我理解你要做的是 / 怎么交付 / 依赖怎么处理」摊开给用户看。
// 非阻塞：只做提示，绝不停下任务；真实约束通过 Prompt 环境契约发给 AI。
// 三层叠加认知架构：卡片头部展示意图来源（上下文/副脑/记忆/本地），
// 语言支持防呆下拉纠正 —— 用户改语言后立即重置流水线重新编译。
import { computed, ref } from "vue";
import { useRequirementStore, clearIntentCache, type IntentSource } from "../../stores/requirement";
import { useAgentStore } from "../../stores/agent";
import { useProjectStore } from "../../stores/project";
import type { CodeLanguage } from "../../stores/skills";
import { recordIntentFeedback, loadIntentFeedback } from "../../utils/intentFeedback";
import { draftIntentCasesFromFeedback, intentFeedbackCoverage } from "../../utils/intentTaskset";

const req = useRequirementStore();
const agent = useAgentStore();
const project = useProjectStore();

const badge = computed(() => {
  const f = req.spec?.feasibility;
  if (f === "blocked") return { text: "需要配置环境", cls: "blocked" };
  if (f === "degradable") return { text: "已自动降级", cls: "degraded" };
  return { text: "可直接开工", cls: "ready" };
});

/** 意图来源展示：三层叠加认知架构的判定标签 */
const sourceMeta = computed<{ text: string; cls: string }>(() => {
  const s: IntentSource | null = req.intentSource;
  switch (s) {
    case "context":
      return { text: "上下文锚定", cls: "ctx" };
    case "brain":
      return { text: "副脑判断", cls: "brain" };
    case "brain-local":
      return { text: "副脑兜底", cls: "brain" };
    case "web-ai":
      return { text: "网页 AI 兜底", cls: "brain" };
    case "memory":
      return { text: "记忆唤醒", cls: "mem" };
    default:
      return { text: "本地识别", cls: "local" };
  }
});

const stateText = (s: string): string =>
  s === "available" ? "可用" : s === "degradable" ? "降级" : "阻断";

/** P0-9 决策可观测：把这次为什么这么判浓缩成一行，细节放 title */
const trace = computed(() => req.intentTrace);
const traceSummary = computed(() => {
  const t = trace.value;
  if (!t) return "";
  return [
    `来源 ${sourceMeta.value.text}`,
    `置信 ${t.confidence}`,
    `${t.elapsedMs}ms`,
    t.cacheHit ? "语义缓存命中" : "",
    t.feedbackHits ? `纠错样本×${t.feedbackHits}` : "",
    t.slotUsed ? "已带多轮槽位" : "",
  ]
    .filter(Boolean)
    .join(" · ");
});
const traceTitle = computed(() => {
  const t = trace.value;
  if (!t) return "";
  return [
    `判定文本：${t.text}`,
    `通道：副脑${t.channel.brain ? "✓" : "✗"} 免费池${t.channel.freePool ? "✓" : "✗"} 网页AI${t.channel.webAi ? "✓" : "✗"}`,
    `分维置信：语言 ${t.dims.language} / 域 ${t.dims.domain} / 形态 ${t.dims.uiType}`,
    t.feedbackSample ? `命中样本：${t.feedbackSample.replace(/^- /, "")}` : "",
    t.missing.length ? `缺失槽位：${t.missing.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
});

/** 用户手动纠正语言：更新意图卡 + 重置流水线重新编译（防呆安全网） */
async function onLanguageChange(e: Event): Promise<void> {
  const lang = (e.target as HTMLSelectElement).value as CodeLanguage;
  if (!req.spec || req.spec.language === lang) return;
  await agent.recompileWithLanguage(lang);
}

// ============================================================================
// P1-2 纠正样本闭环：用户在需求卡上直接标记「判错了」→ 落样本库 + 清语义缓存，
// 并可一键导出「考卷候选用例」JSON 与当前覆盖率（复用 intentTaskset 的纯函数）。
// ============================================================================
const fixOpen = ref(false);
const rightLang = ref<CodeLanguage>("cpp");
const rightUi = ref("");
const rightNote = ref("");
const fixMsg = ref("");

function openFix(): void {
  if (!req.spec) return;
  rightLang.value = req.spec.language;
  rightUi.value = "";
  rightNote.value = "";
  fixMsg.value = "";
  fixOpen.value = true;
}

/** 标记误判：记录用户纠正 → 清意图缓存（下一条同类输入立即用新规则） → 展示覆盖率 */
function onRecordCorrection(): void {
  const t = req.intentTrace;
  if (!t || !req.spec) return;
  const scope = project.root ?? "";
  const wrong = `语言=${req.spec.language}；交付=${req.spec.deliverable}`;
  const right = [
    `语言：${rightLang.value}`,
    rightUi.value ? `形态：${rightUi.value}` : "",
    rightNote.value.trim() ? `说明：${rightNote.value.trim()}` : "",
  ]
    .filter(Boolean)
    .join("，");
  const saved = recordIntentFeedback({
    text: t.text,
    wrong,
    right,
    note: rightNote.value.trim().slice(0, 40) || "需求卡标记误判",
    scope,
  });
  if (!saved) {
    fixMsg.value = "记录失败：缺少纠正结论";
    return;
  }
  clearIntentCache();
  const cov = intentFeedbackCoverage(loadIntentFeedback(scope));
  fixMsg.value = `已记录并清空语义缓存；当前纠错样本覆盖 ${cov.passed}/${cov.total}（${Math.round(cov.accuracy * 100)}%）`;
}

/** 导出考卷候选：把纠正样本转成可粘进冻结考卷的用例草稿（不自动改 INTENT_CASES） */
function onExportDrafts(): void {
  const scope = project.root ?? "";
  const drafts = draftIntentCasesFromFeedback(loadIntentFeedback(scope));
  if (!drafts.length) {
    fixMsg.value = "暂无可导出的考卷候选（纠正结论需包含明确语言或交付形态）";
    return;
  }
  const payload = JSON.stringify(
    { version: 1, exportedAt: new Date().toISOString(), scope, cases: drafts },
    null,
    2,
  );
  try {
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "intent-feedback-cases.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    fixMsg.value = `已导出 ${drafts.length} 条考卷候选`;
  } catch {
    fixMsg.value = "导出失败：当前环境不允许下载";
  }
}
</script>

<template>
  <div v-if="req.spec" class="req-card" :class="req.spec.feasibility">
    <button class="req-head" :title="req.visible ? '收起需求理解卡' : '展开需求理解卡'" @click="req.visible = !req.visible">
      <span class="req-badge" :class="badge.cls">{{ badge.text }}</span>
      <span class="req-title">我理解的需求</span>
      <span class="req-goal-mini">{{ req.spec.deliverable }}</span>
      <span class="req-caret">{{ req.visible ? "▾" : "▸" }}</span>
    </button>
    <button class="req-close" title="关闭需求理解卡（不停止任务）" @click="req.clear()">×</button>

    <div v-if="req.visible" class="req-body">
      <p class="req-goal">「{{ req.spec.goal }}」</p>
      <div class="req-meta">
        <span class="chip">交付：{{ req.spec.deliverable }}</span>
        <label class="chip lang-chip" title="三层叠加意图判断，可手动纠正：改语言后立即重置流水线重新编译">
          语言：
          <select class="lang-select" :value="req.spec.language" @change="onLanguageChange">
            <option value="cpp">C++</option>
            <option value="html">H5</option>
            <option value="python">Python</option>
          </select>
          <span class="caret">▾</span>
        </label>
        <span class="src-badge" :class="sourceMeta.cls" :title="'意图来源：' + sourceMeta.text">
          {{ sourceMeta.text }}
        </span>
        <span v-if="req.spec.gui" class="chip">界面：图形窗口</span>
        <span v-else-if="req.spec.language === 'cpp'" class="chip">界面：控制台</span>
      </div>
      <ul v-if="req.spec.checks.length" class="req-checks">
        <li v-for="c in req.spec.checks" :key="c.id" class="req-check">
          <span class="dot" :class="c.state"></span>
          <span class="ck-state" :class="c.state">{{ stateText(c.state) }}</span>
          <span class="ck-name">{{ c.name }}</span>
          <span class="ck-plan">{{ c.plan }}</span>
        </li>
      </ul>
      <ul v-if="req.spec.notes.length" class="req-notes">
        <li v-for="(n, i) in req.spec.notes" :key="i">{{ n }}</li>
      </ul>
      <div v-if="trace" class="req-trace" :title="traceTitle">
        <span class="trk">判定依据</span>
        <span class="trv">{{ traceSummary }}</span>
        <button class="tr-fix" title="平台理解错了？记一条纠正样本，下条同类输入立即生效" @click.stop="openFix">
          判错了？
        </button>
      </div>
      <!-- P1-2 纠正闭环：记录误判 → 清语义缓存 → 可导出考卷候选 -->
      <div v-if="fixOpen" class="req-fix" @click.stop>
        <div class="rf-row">
          <span class="rf-label">正确语言</span>
          <select v-model="rightLang" class="rf-sel">
            <option value="cpp">C++</option>
            <option value="html">H5</option>
            <option value="python">Python</option>
          </select>
          <span class="rf-label">交付形态</span>
          <select v-model="rightUi" class="rf-sel">
            <option value="">未指定</option>
            <option value="console">控制台</option>
            <option value="gui">桌面窗口</option>
            <option value="web">网页</option>
            <option value="dashboard">大屏/看板</option>
            <option value="mobile">移动端</option>
          </select>
        </div>
        <input v-model="rightNote" class="rf-note" maxlength="60" placeholder="可选：补充一句正确理解" />
        <div class="rf-acts">
          <button class="rf-btn primary" @click="onRecordCorrection">记录纠正</button>
          <button class="rf-btn" @click="onExportDrafts">导出考卷候选</button>
          <button class="rf-btn ghost" @click="fixOpen = false">关闭</button>
          <span v-if="fixMsg" class="rf-msg">{{ fixMsg }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 需求卡 · 深空指挥舱：面板层（surface-1）+ 常规分隔线；颜色只引用 tokens.css 的四核心色与文字三档 */
.req-card {
  flex-shrink: 0; position: relative;
  border-bottom: 1px solid var(--line);
  background: var(--surface-1);
  color: var(--t1);
}
.req-card.degradable { border-bottom-color: color-mix(in srgb, var(--c-gold) 45%, transparent); }
.req-card.blocked { border-bottom-color: color-mix(in srgb, var(--c-alert) 45%, transparent); }
.req-head {
  width: 100%; display: flex; align-items: center; gap: 8px;
  padding: 8px 34px 8px 10px; border: none; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.req-head:hover { background: var(--ink-1); }
/* 状态徽标：方角标签（8px），用「描边」而非实心底，避免整行都在发光 */
.req-badge {
  flex-shrink: 0; padding: 1px 8px; border: 1px solid transparent; border-radius: var(--r-sm);
  font-size: 12px; font-weight: 600; line-height: 1.5; white-space: nowrap;
}
.req-badge.ready {
  color: var(--c-gold);
  background: color-mix(in srgb, var(--c-gold) 12%, transparent);
  border-color: color-mix(in srgb, var(--c-gold) 45%, transparent);
}
.req-badge.degraded {
  color: var(--c-gold);
  background: color-mix(in srgb, var(--c-gold) 20%, transparent);
  border-color: var(--c-gold);
}
.req-badge.blocked {
  color: var(--c-alert);
  background: color-mix(in srgb, var(--c-alert) 14%, transparent);
  border-color: color-mix(in srgb, var(--c-alert) 45%, transparent);
}
.req-title { flex-shrink: 0; font-size: 13px; font-weight: 600; }
.req-goal-mini {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--fs-13); color: var(--t2);
}
.req-caret { flex-shrink: 0; font-size: var(--fs-12); color: var(--t3); }
.req-close {
  position: absolute; top: 5px; right: 5px; width: 24px; height: 24px;
  padding: 0; line-height: 1; border: none; border-radius: var(--r-sm);
  background: transparent; color: var(--t3); font-size: 15px; cursor: pointer;
  transition: background var(--dur) ease, color var(--dur) ease;
}
.req-close:hover { color: var(--c-alert); background: var(--ink-1); }
.req-body {
  padding: 0 12px 9px; display: flex; flex-direction: column; gap: 7px;
  /* 展开时也封顶：最多占右侧约四成高度，超出内部滚动，绝不把代码预览挤扁 */
  max-height: min(calc(40vh / var(--ui-scale, 1)), 320px); overflow-y: auto;
}
.req-goal {
  margin: 0; font-size: 13px; line-height: 1.6;
  word-break: break-word; white-space: pre-wrap;
}
.req-meta { display: flex; flex-wrap: wrap; gap: 6px; }
/* 信息标签：中性底 + 常规描边，不再是满行淡蓝 */
.chip {
  padding: 2px 8px; border-radius: var(--r-sm); font-size: 12px;
  color: var(--t1); background: var(--surface-2); border: 1px solid var(--line);
}
/* 语言防呆下拉：可点选纠正，改后立即重置流水线重编译 */
.lang-chip {
  display: inline-flex; align-items: center; gap: 3px; padding-right: 5px; cursor: default;
}
.lang-select {
  appearance: none; -webkit-appearance: none;
  border: none; background: transparent; color: inherit;
  font: inherit; font-size: 12px; font-weight: 600; padding: 0; cursor: pointer;
  outline: none;
}
.lang-select option { color: #1a1a1a; background: #fff; }
.caret { font-size: var(--fs-12); color: var(--t3); pointer-events: none; }
/* 三层叠加意图来源标签：只用形态区分——实心=大脑推断，描边=上下文/记忆，中性=本地（不再各占一个色相） */
.src-badge {
  flex-shrink: 0; padding: 1px 8px; border: 1px solid transparent; border-radius: 999px;
  font-size: var(--fs-12); font-weight: 600; line-height: 1.5;
}
.src-badge.ctx {
  color: var(--c-glow);
  background: color-mix(in srgb, var(--c-glow) 12%, transparent);
  border-color: color-mix(in srgb, var(--c-glow) 45%, transparent);
}
.src-badge.brain { color: var(--surface-0); background: var(--c-glow); border-color: var(--c-glow); font-weight: 700; }
.src-badge.mem {
  color: var(--c-gold);
  background: color-mix(in srgb, var(--c-gold) 12%, transparent);
  border-color: color-mix(in srgb, var(--c-gold) 45%, transparent);
}
.src-badge.local { color: var(--t2); background: var(--ink-1); border-color: var(--line); }
.req-checks { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.req-check {
  display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
  font-size: var(--fs-13); line-height: 1.5;
}
.dot { flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; transform: translateY(-1px); }
.dot.available { background: var(--success); }
.dot.degradable { background: var(--c-gold); }
.dot.blocked { background: var(--c-alert); }
.ck-state { flex-shrink: 0; font-weight: 600; font-size: var(--fs-12); }
.ck-state.available { color: var(--success); }
.ck-state.degradable { color: var(--c-gold); }
.ck-state.blocked { color: var(--c-alert); }
.ck-name { flex-shrink: 0; font-weight: 600; }
.ck-plan { flex: 1; min-width: 0; color: var(--t2); word-break: break-word; }
/* 提示 / 纠正类信息统一用「极客金」这一种警告色（原来琥珀色与金色并存） */
.req-notes {
  margin: 0; padding: 6px 10px; list-style: none; border-radius: var(--r-sm);
  background: color-mix(in srgb, var(--c-gold) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-gold) 30%, transparent);
  font-size: 12px; line-height: 1.6; color: var(--c-gold);
}
/* P0-9 决策可观测：一行展示来源 / 置信 / 耗时 / 缓存 / 命中样本，细节看 title */
.req-trace {
  display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
  font-size: var(--fs-12); line-height: 1.5; color: var(--t2);
  padding-top: 4px; border-top: 1px solid var(--line);
}
.req-trace .trk { flex-shrink: 0; font-weight: 600; color: var(--t1); }
.req-trace .trv { flex: 1; min-width: 0; word-break: break-word; }
.tr-fix {
  flex-shrink: 0; padding: 1px 8px; border-radius: 999px; cursor: pointer;
  font-size: var(--fs-12); font-weight: 600;
  color: var(--c-gold); background: color-mix(in srgb, var(--c-gold) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-gold) 40%, transparent);
}
.tr-fix:hover { background: color-mix(in srgb, var(--c-gold) 24%, transparent); }
/* P1-2 纠正面板 */
.req-fix {
  display: flex; flex-direction: column; gap: 6px; padding: 8px 10px;
  border-radius: var(--r-sm); background: color-mix(in srgb, var(--c-gold) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-gold) 30%, transparent);
}
.rf-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.rf-label { font-weight: 600; color: var(--t2); }
.rf-sel, .rf-note {
  padding: 2px 6px; border-radius: var(--r-sm); font: inherit; font-size: 12px;
  color: var(--t1); background: var(--surface-0);
  border: 1px solid var(--line); outline: none;
}
.rf-note { width: 100%; }
.rf-acts { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.rf-btn {
  padding: 2px 9px; border-radius: var(--r-sm); cursor: pointer;
  font-size: 12px; font-weight: 600; font: inherit;
  color: var(--t1); background: transparent;
  border: 1px solid var(--line-strong);
}
.rf-btn.primary { color: var(--surface-0); background: var(--c-gold); border-color: var(--c-gold); font-weight: 700; }
.rf-btn.ghost { color: var(--t2); }
.rf-btn:hover { filter: brightness(1.08); }
.rf-msg { flex: 1; min-width: 0; color: var(--t2); word-break: break-word; }
/* 浅色主题：令牌已自适应（--c-gold / --c-alert / --surface-* / --ink-1 均有浅色值），只剩成功色需要加深。
   注：旧规则写的是 .ck-state.degraded，而实际类名是 .degradable，一直没生效；现在三档都走令牌。 */
:global(:root[data-theme="light"]) .ck-state.available { color: #047857; }
</style>
