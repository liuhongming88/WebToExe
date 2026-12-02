<script setup lang="ts">
// 计划流水线：把 Plan JSON 渲染成横向进度条（步骤1完成 → 步骤2进行中 → 步骤3等待）。
// 极客感：深色卡 + 霓虹渐变连线 + 状态发光；只读 plan store，不碰业务。
import { computed } from "vue";
import { usePlanStore } from "../../stores/plan";

const planStore = usePlanStore();
const plan = computed(() => planStore.current);
const steps = computed(() => plan.value?.steps ?? []);

const ICON: Record<string, string> = {
  pending: "⏳",
  doing: "🔄",
  done: "✅",
  blocked: "⛔",
  skipped: "⏭",
  failed: "❌",
};

const doneCount = computed(
  () => steps.value.filter((s) => s.status === "done" || s.status === "skipped").length,
);
const pct = computed(() =>
  steps.value.length ? Math.round((doneCount.value / steps.value.length) * 100) : 0,
);
</script>

<template>
  <div v-if="steps.length" class="plan-pipe">
    <div class="pp-head">
      <span class="pp-title">🗺 执行计划 <b>v{{ plan?.version ?? 0 }}</b></span>
      <span class="pp-pct">{{ doneCount }}/{{ steps.length }} · {{ pct }}%</span>
      <span v-if="plan?.goal" class="pp-goal" :title="plan.goal">{{ plan.goal }}</span>
    </div>

    <div class="pp-track">
      <div
        v-for="(s, i) in steps"
        :key="s.id"
        class="pp-step"
        :class="s.status"
      >
        <div class="pp-dot">{{ ICON[s.status] || "•" }}</div>
        <div class="pp-body">
          <div class="pp-name" :title="s.task || s.title">{{ s.title }}</div>
          <div class="pp-meta">
            <span v-if="s.role" class="pp-role">{{ s.role }}</span>
            <span class="pp-st">{{ s.status }}</span>
          </div>
        </div>
        <div v-if="i < steps.length - 1" class="pp-line" :class="s.status"></div>
      </div>
    </div>

    <div class="pp-bar"><div class="pp-fill" :style="{ width: pct + '%' }"></div></div>
  </div>
</template>

<style scoped>
.plan-pipe {
  margin: 0 12px 10px;
  padding: 10px 14px 12px;
  border: 1px solid var(--accent)33;
  border-radius: 12px;
  background: linear-gradient(180deg, #0b1428ee, #0a1224ee);
  box-shadow: 0 0 0 1px var(--accent)11 inset, 0 8px 24px #00000044;
}
.pp-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: #9fb3d9;
  margin-bottom: 10px;
}
.pp-title {
  color: #e6f1ff;
  font-weight: 700;
  letter-spacing: 0.5px;
}
.pp-title b {
  color: var(--accent);
  font-weight: 700;
}
.pp-pct {
  color: #34d399;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.pp-goal {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #647aa8;
  font-size: var(--fs-12);
}
.pp-track {
  display: flex;
  align-items: center;
  gap: 0;
  overflow-x: auto;
  padding-bottom: 2px;
}
.pp-step {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.pp-dot {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 13px;
  border: 1px solid #1d2c52;
  background: #0b1428;
  transition: all 0.25s;
}
.pp-body {
  max-width: 150px;
}
.pp-name {
  font-size: 12px;
  color: #e6f1ff;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 150px;
}
.pp-meta {
  display: flex;
  gap: 6px;
  margin-top: 2px;
  font-size: var(--fs-12);
}
.pp-role {
  color: var(--accent);
  border: 1px solid var(--accent)44;
  border-radius: 999px;
  padding: 0 6px;
}
.pp-st {
  color: #647aa8;
}
.pp-line {
  width: 26px;
  height: 2px;
  margin: 0 4px;
  background: #1d2c52;
  border-radius: 2px;
}

/* 状态着色：doing 霓虹脉冲、done 绿、failed 红、pending 灰 */
.pp-step.doing .pp-dot {
  border-color: var(--accent);
  box-shadow: 0 0 10px var(--accent)88, 0 0 2px var(--accent);
  animation: pp-pulse 1.6s ease-in-out infinite;
}
.pp-step.doing .pp-st {
  color: var(--accent);
  font-weight: 700;
}
.pp-step.done .pp-dot {
  border-color: #34d399;
  box-shadow: 0 0 6px #34d39955;
}
.pp-step.done .pp-name {
  color: #34d399;
}
.pp-step.failed .pp-dot {
  border-color: var(--c-alert);
  box-shadow: 0 0 8px #f8717166;
}
.pp-step.failed .pp-st,
.pp-step.failed .pp-name {
  color: var(--c-alert);
}
.pp-step.pending .pp-dot {
  opacity: 0.7;
}
.pp-line.done {
  background: linear-gradient(90deg, #34d399, var(--accent));
}
.pp-line.doing {
  background: linear-gradient(90deg, var(--accent), #1d2c52);
}
.pp-line.failed {
  background: var(--c-alert);
}

.pp-bar {
  height: 6px;
  margin-top: 10px;
  border-radius: 4px;
  background: #0b1428;
  border: 1px solid #16233f;
  overflow: hidden;
}
.pp-fill {
  height: 100%;
  border-radius: 4px;
  background: linear-gradient(90deg, var(--accent), var(--accent), #34d399);
  transition: width 0.35s cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes pp-pulse {
  0%,
  100% {
    box-shadow: 0 0 6px var(--accent)66;
  }
  50% {
    box-shadow: 0 0 14px var(--accent)bb;
  }
}
</style>
