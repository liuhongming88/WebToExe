<script setup lang="ts">
// 「专家 / 团队办公室」合并面板（V8.5）：
//   上半 = 虚拟办公室 HUD 看板（指标带 + 实时任务流 + 值班员 + 工单台账，主题色跟随全局）；
//   下半 = 专家团队操作台（五层名册 + 协作室 + 责任派活 + L2 召唤），折叠收纳、点开即用。
// 互联互通：两个子面板共享同一套 Pinia store（employee / taskQueue / devmode /
//   teamCollaboration / teamWork / office / officeLive），派活、召唤、协作一旦发生，
//   上方看板的「实时忙碌 / 主队列排队 / 协作中 / 在办工单」即时联动，不另造执行器。
import OfficePanel from "./OfficePanel.vue";
import TeamPanel from "./TeamPanel.vue";
import ExpertPoolPanel from "./ExpertPoolPanel.vue";
</script>

<template>
  <div class="team-office">
    <!-- 看板：组织架构用核心 L0+L1 正方形卡片展示，完整名册（含 L2/L3/L4）在下方折叠区 -->
    <OfficePanel />

    <!-- 领域专家池：后端 experts.rs 下发的 16 名领域专家 + 3 内置团（与岗位名册两个维度） -->
    <details class="team-desk">
      <summary class="team-desk-summary">
        <span class="team-desk-ico" aria-hidden="true">🧠</span>
        <span class="team-desk-title">领域专家池 · 内置团</span>
        <span class="team-desk-tip">法务 / 金融 / 工程 / 网文… 按需召唤</span>
        <span class="team-desk-caret" aria-hidden="true"></span>
      </summary>
      <div class="team-desk-body">
        <ExpertPoolPanel />
      </div>
    </details>

    <!-- 操作台：完整专家名册 + 协作室 + 责任派活，折叠收纳 -->
    <details class="team-desk">
      <summary class="team-desk-summary">
        <span class="team-desk-ico" aria-hidden="true">👥</span>
        <span class="team-desk-title">专家名册 · 协作室 · 责任派活</span>
        <span class="team-desk-tip">点开操作 · 实时状态与上方看板互通</span>
        <span class="team-desk-caret" aria-hidden="true"></span>
      </summary>
      <div class="team-desk-body">
        <TeamPanel />
      </div>
    </details>
  </div>
</template>

<style scoped>
.team-office {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.team-desk {
  border: 1px solid color-mix(in srgb, var(--accent) 26%, var(--surface-2));
  border-radius: 12px;
  background: color-mix(in srgb, var(--accent) 3%, #12151f);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.2), 0 6px 24px rgba(0, 0, 0, 0.32);
}
.team-desk-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  cursor: pointer;
  list-style: none;
  user-select: none;
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 14%, transparent), transparent);
  border-bottom: 1px solid transparent;
  border-radius: 12px 12px 0 0;
}
.team-desk[open] .team-desk-summary {
  border-bottom-color: color-mix(in srgb, var(--accent) 26%, var(--surface-2));
}
.team-desk-summary::-webkit-details-marker {
  display: none;
}
.team-desk-caret::after {
  content: "▸";
  font-size: 12px;
  color: var(--t2);
}
.team-desk[open] .team-desk-caret::after {
  content: "▾";
}
.team-desk-ico {
  font-size: 15px;
}
.team-desk-title {
  font-size: var(--fs-13);
  font-weight: 700;
  color: var(--t1);
}
.team-desk:hover .team-desk-title {
  color: var(--accent);
}
.team-desk-tip {
  font-size: var(--fs-12);
  color: var(--t3);
  margin-left: auto;
}
.team-desk-body {
  padding: 0 10px 12px;
}
</style>
