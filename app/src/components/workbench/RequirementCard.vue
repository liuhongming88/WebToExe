<script setup lang="ts">
// 需求理解卡：发送前把「我理解你要做的是 / 怎么交付 / 依赖怎么处理」摊开给用户看。
// 非阻塞：只做提示，绝不停下任务；真实约束通过 Prompt 环境契约发给 AI。
import { computed } from "vue";
import { useRequirementStore } from "../../stores/requirement";

const req = useRequirementStore();

const badge = computed(() => {
  const f = req.spec?.feasibility;
  if (f === "blocked") return { text: "需要配置环境", cls: "blocked" };
  if (f === "degradable") return { text: "已自动降级", cls: "degraded" };
  return { text: "可直接开工", cls: "ready" };
});

const langLabel = computed(() => {
  const lang = req.spec?.language;
  if (lang === "python") return "Python";
  if (lang === "html") return "H5";
  return "C++";
});

const stateText = (s: string): string =>
  s === "available" ? "可用" : s === "degradable" ? "降级" : "阻断";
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
        <span class="chip">语言：{{ langLabel }}</span>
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
.req-head:hover { background: rgba(77, 141, 255, 0.07); }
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
  max-height: min(40vh, 320px); overflow-y: auto;
}
.req-goal {
  margin: 0; font-size: 12.5px; line-height: 1.55;
  word-break: break-word; white-space: pre-wrap;
}
.req-meta { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  padding: 2px 8px; border-radius: 6px; font-size: 11px;
  color: var(--text-main); background: rgba(77, 141, 255, 0.12);
  border: 1px solid rgba(77, 141, 255, 0.24);
}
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
