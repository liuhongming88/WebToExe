<script setup lang="ts">
import { RouterLink } from "vue-router";
import { useThemeStore } from "../../stores/theme";
import ModeSwitch from "../common/ModeSwitch.vue";

const theme = useThemeStore();
</script>

<template>
  <header class="header">
    <div class="brand" title="WebToExe AI 软件工厂">
      <span class="tag">WebToExe</span>
      <span class="brand-sub">AI 软件工厂</span>
    </div>

    <div class="actions">
      <!-- 模式切换：儿童模式靠右，浅色药丸（与顶栏暖白背景一致） -->
      <ModeSwitch class="header-seg" />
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
/* 右侧模式分段控制器 */
.header-seg { flex-shrink: 0; min-width: 236px; margin-right: 2px; }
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
