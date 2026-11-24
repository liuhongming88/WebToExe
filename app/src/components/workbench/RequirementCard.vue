<script setup lang="ts">
// 需求理解卡：发送前把「我理解你要做的是 / 怎么交付 / 依赖怎么处理」摊开给用户看。
// 非阻塞：只做提示，绝不停下任务；真实约束通过 Prompt 环境契约发给 AI。
// 三层叠加认知架构：卡片头部展示意图来源（上下文/副脑/记忆/本地），
// 语言支持防呆下拉纠正 —— 用户改语言后立即重置流水线重新编译。
import { computed } from "vue";
import { useRequirementStore, type IntentSource } from "../../stores/requirement";
import { useAgentStore } from "../../stores/agent";
import type { CodeLanguage } from "../../stores/skills";

const req = useRequirementStore();
const agent = useAgentStore();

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

/** 用户手动纠正语言：更新意图卡 + 重置流水线重新编译（防呆安全网） */
async function onLanguageChange(e: Event): Promise<void> {
  const lang = (e.target as HTMLSelectElement).value as CodeLanguage;
  if (!req.spec || req.spec.language === lang) return;
  await agent.recompileWithLanguage(lang);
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
    </div>
  </div>
</template>

<style scoped>
.req-card {
  flex-shrink: 0; position: relative;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-base);
  color: var(--text-main);
}
.req-card.degradable { border-bottom-color: rgba(250, 204, 21, 0.45); }
.req-card.blocked { border-bottom-color: rgba(239, 68, 68, 0.45); }
.req-head {
  width: 100%; display: flex; align-items: center; gap: 8px;
  padding: 7px 34px 7px 10px; border: none; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.req-head:hover { background: color-mix(in srgb, var(--accent) 7%, transparent); }
.req-badge {
  flex-shrink: 0; padding: 1px 7px; border-radius: 999px;
  font-size: 11px; font-weight: 700; line-height: 1.5;
}
.req-badge.ready { color: #6ee7b7; background: rgba(16, 185, 129, 0.18); }
.req-badge.degraded { color: #ffd166; background: rgba(250, 204, 21, 0.16); }
.req-badge.blocked { color: #fca5a5; background: rgba(239, 68, 68, 0.16); }
.req-title { flex-shrink: 0; font-size: 12.5px; font-weight: 700; }
.req-goal-mini {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11.5px; opacity: 0.6;
}
.req-caret { flex-shrink: 0; font-size: 11px; opacity: 0.7; }
.req-close {
  position: absolute; top: 4px; right: 4px; width: 22px; height: 22px;
  padding: 0; line-height: 1; border: none; border-radius: 5px;
  background: transparent; color: inherit; opacity: 0.65; font-size: 15px; cursor: pointer;
}
.req-close:hover { opacity: 1; background: rgba(255, 255, 255, 0.08); }
.req-body {
  padding: 0 12px 9px; display: flex; flex-direction: column; gap: 7px;
  /* 展开时也封顶：最多占右侧约四成高度，超出内部滚动，绝不把代码预览挤扁 */
  max-height: min(calc(40vh / var(--ui-scale, 1)), 320px); overflow-y: auto;
}
.req-goal {
  margin: 0; font-size: 12.5px; line-height: 1.55;
  word-break: break-word; white-space: pre-wrap;
}
.req-meta { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  padding: 2px 8px; border-radius: 6px; font-size: 11px;
  color: var(--text-main); background: color-mix(in srgb, var(--accent) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 24%, transparent);
}
/* 语言防呆下拉：可点选纠正，改后立即重置流水线重编译 */
.lang-chip {
  display: inline-flex; align-items: center; gap: 3px; padding-right: 5px; cursor: default;
}
.lang-select {
  appearance: none; -webkit-appearance: none;
  border: none; background: transparent; color: inherit;
  font: inherit; font-size: 11px; font-weight: 700; padding: 0; cursor: pointer;
  outline: none;
}
.lang-select option { color: #1a1a1a; background: #fff; }
.caret { font-size: 9px; opacity: 0.7; pointer-events: none; }
/* 三层叠加意图来源标签 */
.src-badge {
  flex-shrink: 0; padding: 1px 7px; border-radius: 999px;
  font-size: 10.5px; font-weight: 700; line-height: 1.5;
}
.src-badge.ctx { color: #a78bfa; background: rgba(139, 92, 246, 0.16); }
.src-badge.brain { color: #38bdf8; background: rgba(56, 189, 248, 0.16); }
.src-badge.mem { color: #fbbf24; background: rgba(250, 204, 21, 0.16); }
.src-badge.local { color: #9ca3af; background: rgba(156, 163, 175, 0.16); }
:global(:root[data-theme="light"]) .src-badge.ctx { color: #6d28d9; background: #ede9fe; }
:global(:root[data-theme="light"]) .src-badge.brain { color: #0369a1; background: #e0f2fe; }
:global(:root[data-theme="light"]) .src-badge.mem { color: #8a6100; background: #fef3c7; }
:global(:root[data-theme="light"]) .src-badge.local { color: #4b5563; background: #f3f4f6; }
.req-checks { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 5px; }
.req-check {
  display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
  font-size: 11.5px; line-height: 1.45;
}
.dot { flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; transform: translateY(-1px); }
.dot.available { background: #34d399; }
.dot.degradable { background: #fbbf24; }
.dot.blocked { background: #f87171; }
.ck-state { flex-shrink: 0; font-weight: 700; font-size: 10.5px; }
.ck-state.available { color: #34d399; }
.ck-state.degradable { color: #fbbf24; }
.ck-state.blocked { color: #f87171; }
.ck-name { flex-shrink: 0; font-weight: 600; }
.ck-plan { flex: 1; min-width: 0; opacity: 0.75; word-break: break-word; }
.req-notes {
  margin: 0; padding: 6px 10px; list-style: none; border-radius: 7px;
  background: rgba(250, 204, 21, 0.1); border: 1px solid rgba(250, 204, 21, 0.28);
  font-size: 11px; line-height: 1.5; color: #fbbf24;
}
:global(:root[data-theme="light"]) .req-badge.ready { color: #047857; background: #d1fae5; }
:global(:root[data-theme="light"]) .req-badge.degraded,
:global(:root[data-theme="light"]) .req-notes { color: #8a6100; }
:global(:root[data-theme="light"]) .req-badge.degraded { background: #fef3c7; }
:global(:root[data-theme="light"]) .req-notes { background: #fff8e1; border-color: #e6c35c; }
:global(:root[data-theme="light"]) .req-badge.blocked { color: #b91c1c; background: #fee2e2; }
:global(:root[data-theme="light"]) .ck-state.available { color: #047857; }
:global(:root[data-theme="light"]) .ck-state.degraded { color: #8a6100; }
:global(:root[data-theme="light"]) .ck-state.blocked { color: #b91c1c; }
</style>
