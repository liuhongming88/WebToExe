<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useThemeStore } from "../../stores/theme";
import { useOrchestratorStore } from "../../stores/orchestrator";
import { useKidmodeStore } from "../../stores/kidmode";
import { useDevmodeStore } from "../../stores/devmode";

const theme = useThemeStore();
const orchestrator = useOrchestratorStore();
const kid = useKidmodeStore();
const dev = useDevmodeStore();

/** 当前模式状态（只读展示，切换入口在底部输入工具栏） */
const mode = computed(() =>
  kid.enabled
    ? { icon: "👦", label: "儿童" }
    : dev.enabled
      ? { icon: "🚀", label: "开发者" }
      : { icon: "🛠", label: "专业" },
);
</script>

<template>
  <header class="header">
    <div class="brand" title="WebToExe AI 软件工厂">
      <span class="tag">WebToExe</span>
      <span class="brand-sub">AI 软件工厂</span>
    </div>

    <div class="actions">
      <!-- 当前模式状态（只读，随底部工具栏切换即时同步） -->
      <span class="mode-chip" :title="`当前模式：${mode.label}（在底部输入工具栏切换）`">
        {{ mode.icon }} {{ mode.label }}
      </span>
      <!-- 总控徽标：所有任务唯一入口的实时状态（需求分析 / 环境部署 / 代码生成 / 修复） -->
      <span
        class="orch-pill"
        :class="orchestrator.badge.level"
        :title="`总控调度 Agent · ${orchestrator.badge.text}${orchestrator.lastPrompt ? ' · ' + orchestrator.lastPrompt.slice(0, 60) : ''}`"
      >
        👑 {{ orchestrator.badge.text }}
      </span>
      <button
        class="icon-btn theme"
        disabled
        title="儿童模式已锁定浅色主题"
        aria-label="儿童模式已锁定浅色主题"
      >
        {{ theme.toggleIcon }}
      </button>
      <RouterLink to="/settings" class="gear" title="设置">⚙</RouterLink>
    </div>
  </header>
</template>

<style scoped>
.header {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 12px;
  flex-wrap: nowrap;
  min-height: 48px; height: auto;
  padding: 6px 16px;
  background: var(--bg-header);
  border-bottom: 1px solid var(--border-color);
}
.brand { display: flex; align-items: baseline; gap: 6px; flex-shrink: 0; }
.brand-sub { font-size: 11px; font-weight: 600; letter-spacing: 0.5px; color: var(--text-muted); white-space: nowrap; }
.tag {
  font-size: 16px;
  font-weight: 800;
  letter-spacing: 0.5px;
  line-height: 1.2;
  background: linear-gradient(135deg, #ff8fb5, #a78bfa 55%, #6ea8fe);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
  white-space: nowrap;
}
.actions {
  display: flex; align-items: center; gap: 8px;
  flex-wrap: wrap; flex-shrink: 0; margin-left: auto;
}
/* 当前模式状态：只读小胶囊，不承载任何切换入口 */
.mode-chip {
  flex-shrink: 0; font-size: 11px; line-height: 1; padding: 5px 10px;
  border: 1px solid var(--border-color); border-radius: 999px;
  color: var(--text-muted); background: transparent;
  white-space: nowrap; user-select: none;
}
/* 总控徽标：金色胶囊，busy 时呼吸脉冲 */
.orch-pill {
  flex-shrink: 0; font-size: 11px; line-height: 1; padding: 5px 10px;
  border: 1px solid rgba(214, 178, 86, 0.45); border-radius: 999px;
  color: #e8c979; background: rgba(214, 178, 86, 0.1);
  white-space: nowrap; user-select: none;
}
.orch-pill.busy { animation: orch-pulse 1.8s ease-in-out infinite; }
.orch-pill.ok { color: #7bdcb5; border-color: rgba(123, 220, 181, 0.5); background: rgba(123, 220, 181, 0.12); }
.orch-pill.err { color: #ff8f8f; border-color: rgba(255, 143, 143, 0.5); background: rgba(255, 143, 143, 0.12); }
.orch-pill.idle { opacity: 0.55; }
@keyframes orch-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(214, 178, 86, 0); }
  50% { box-shadow: 0 0 0 3px rgba(214, 178, 86, 0.16); }
}
.gear { text-decoration: none; font-size: 16px; color: var(--text-muted); }
.gear:hover { color: #fff; }
.icon-btn {
  width: 28px; height: 28px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 15px; line-height: 1;
  border: 1px solid transparent; border-radius: 4px;
  background: transparent; color: var(--text-main); cursor: pointer;
}
/* 儿童模式锁定主题：按钮置灰且不响应悬停 */
.icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.icon-btn:disabled:hover { border-color: transparent; background: transparent; }
</style>
