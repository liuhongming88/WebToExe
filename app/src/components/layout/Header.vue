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

/** 当前模式状态（儿童模式顶栏只显示「专业」胶囊；点击一键切回专业工作台） */
const mode = computed(() =>
  kid.enabled
    ? { icon: "🛠", label: "专业" }
    : dev.enabled
      ? { icon: "🚀", label: "开发者" }
      : { icon: "🛠", label: "专业" },
);

/** 点击模式胶囊：儿童模式 → 一键切回专业工作台（原 KidHome 右上角「🛠 专业模式」入口移植至此） */
function exitToPro() {
  if (kid.enabled) void kid.set(false);
}
</script>

<template>
  <header class="header">
    <div class="brand" title="WebToExeLhm AI 软件工厂">
      <span class="tag">WebToExeLhm</span>
      <span class="brand-sub">AI 软件工厂</span>
    </div>

    <div class="actions">
      <!-- 当前模式胶囊：儿童模式下显示「专业」图标，点击一键切回专业工作台 -->
      <button
        class="mode-chip"
        :title="`当前模式：儿童 · 点击切换到专业工作台`"
        aria-label="点击切换到专业工作台"
        @click="exitToPro"
      >
        {{ mode.icon }} {{ mode.label }}
      </button>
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
      <!-- 手机遥控入口已统一收到窗口标题栏（TitleBar 的 📱，位于最小化按钮左边），
           儿童模式顶栏不再重复放一枚胶囊按钮 -->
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
/* 当前模式胶囊：儿童模式下可点击切回专业工作台 */
.mode-chip {
  flex-shrink: 0; font-size: 11px; line-height: 1; padding: 5px 10px;
  border: 1px solid var(--border-color); border-radius: 999px;
  color: var(--text-muted); background: transparent;
  white-space: nowrap; user-select: none; cursor: pointer;
  transition: color 0.2s ease, border-color 0.2s ease, background 0.2s ease;
}
.mode-chip:hover {
  color: var(--text-main);
  border-color: var(--accent);
  background: rgba(77, 141, 255, 0.1);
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
/* 手机遥控入口已上移到标题栏（TitleBar 的 📱），此处不再保留胶囊按钮样式 */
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
