<script setup lang="ts">
// 领域专家池面板（V9.1）：后端 experts.rs 下发的 16 名领域专家 + 3 内置团。
// 与 TeamPanel（岗位人设 / 五层名册）是两个维度：这里是「领域专家视角」，召唤由主脑
// summon_expert / summon_expert_team / summon_experts 注入人格视角。这里只做展示。
import { computed, onMounted } from "vue";
import { useExpertsStore } from "../../stores/experts";

const store = useExpertsStore();
onMounted(() => store.load());

// division 展示顺序（固定，避免后端顺序抖动）
const DIV_ORDER = ["法务", "金融", "产品", "工程", "数据", "研究", "内容", "设计"];

const grouped = computed(() => {
  const out: Array<{ division: string; items: typeof store.experts }> = [];
  for (const d of DIV_ORDER) {
    const items = store.experts.filter((e) => e.division === d);
    if (items.length) out.push({ division: d, items });
  }
  return out;
});
</script>

<template>
  <div class="expert-pool">
    <div class="ep-head">
      <span class="ep-title">🧠 领域专家池</span>
      <span class="ep-count">{{ store.experts.length }} 名专家 · {{ store.teams.length }} 内置团</span>
      <span class="ep-tip">主脑按需 summon_expert 召唤；@专家 可手动点名</span>
    </div>

    <div v-if="!store.loaded" class="ep-empty">专家名册加载中…</div>

    <template v-else>
      <!-- 专家：按分区分组 -->
      <div v-for="g in grouped" :key="g.division" class="ep-group">
        <div class="ep-div">{{ g.division }}</div>
        <div class="ep-grid">
          <div v-for="e in g.items" :key="e.slug" class="ep-card" :title="e.description">
            <div class="ep-card-name">
              <span class="ep-card-slug">@{{ e.slug }}</span>
              <span class="ep-card-title">{{ e.name }}</span>
            </div>
            <div class="ep-card-desc">{{ e.description }}</div>
          </div>
        </div>
      </div>

      <!-- 内置团 -->
      <div v-if="store.teams.length" class="ep-group">
        <div class="ep-div">内置专家团（summon_expert_team）</div>
        <div class="ep-grid">
          <div v-for="t in store.teams" :key="t.id" class="ep-card ep-card-team" :title="`${t.goal}\n交付：${t.delivery}`">
            <div class="ep-card-name">
              <span class="ep-card-slug">{{ t.id }}</span>
              <span class="ep-card-title">{{ t.name }}</span>
              <span class="ep-card-n">{{ t.members.length }} 人</span>
            </div>
            <div class="ep-card-desc">{{ t.description }}</div>
            <div class="ep-card-members">{{ t.members.map((m) => m.expert).join(" · ") }}</div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.expert-pool { display: flex; flex-direction: column; gap: 10px; }
.ep-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.ep-title { font-weight: 600; color: var(--t1); }
.ep-count { color: var(--accent); font-size: 12px; }
.ep-tip { color: var(--t3); font-size: 12px; margin-left: auto; }
.ep-empty { color: var(--t3); padding: 8px 0; font-size: 13px; }
.ep-group { display: flex; flex-direction: column; gap: 6px; }
.ep-div { color: var(--t2); font-size: 12px; font-weight: 600; }
.ep-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }
.ep-card {
  border: 1px solid color-mix(in srgb, var(--accent) 16%, var(--surface-2));
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 4%, #12151f);
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ep-card-name { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ep-card-slug { color: var(--accent); font-family: monospace; font-size: 12px; }
.ep-card-title { color: var(--t1); font-weight: 600; font-size: 13px; }
.ep-card-n { color: var(--t3); font-size: 12px; margin-left: auto; }
.ep-card-desc { color: var(--t3); font-size: 12px; line-height: 1.5; }
.ep-card-members { color: var(--t2); font-family: monospace; font-size: 12px; }
</style>
