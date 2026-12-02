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

/** 顶栏胶囊：反映当前档位（儿童=🍭 儿童 / 开发者=🚀 开发者 / 专业=🛠 专业），
 *  与 ModeSwitch 三档一致；点击进入开发者终端（儿童页点击回终端；专业点击进终端）。 */
const mode = computed(() =>
  kid.enabled
    ? { icon: "🍭", label: "儿童" }
    : dev.enabled
      ? { icon: "🚀", label: "开发者" }
      : { icon: "🛠", label: "专业" },
);

/** 顶栏胶囊点击：统一落到开发者终端（三档都能点进来，与 ModeSwitch 的 dev 档一致） */
function exitToPro() {
  if (!kid.enabled && dev.enabled) return;
  void kid.set(false);
  if (!dev.enabled) dev.setEnabled(true);
}

/**
 * V8.0 重置当前工作区：界面状态（引导遮罩 / 终端 / 分屏 / 任务队列）一旦重叠错乱，
 * 点此强制刷新全部 UI 状态。先弹原生确认（未保存的临时状态会被清空），
 * 确认后整页 reload —— Pinia 全部 store 从 localStorage 重新初始化，
 * 所有组件重新挂载，彻底消除「纯文本粘贴后界面重叠错乱」这类状态残留。
 */
function resetWorkspace() {
  const ok = window.confirm(
    "确定要重置当前工作区并刷新界面吗？\n未保存的临时状态（终端输出 / 当前代码预览 / 任务队列）将被清空，项目目录与已生成产物不受影响。",
  );
  if (!ok) return;
  // 先落盘布局偏好，避免 reload 前有 $subscribe 还没跑完的丢失
  try {
    location.reload();
  } catch {
    /* reload 不可用（极老 WebView）时退而求其次清空缓存状态 */
  }
}
</script>

<template>
  <header class="header">
    <div class="brand" title="WebToExeLhm AI 软件工厂">
      <span class="tag">WebToExeLhm</span>
      <span class="brand-sub">AI 软件工厂</span>
    </div>

    <div class="actions">
      <!-- 模式胶囊：显示当前档位（儿童/开发者/专业），点击统一进入开发者终端 -->
      <button
        class="mode-chip"
        :title="`当前：${mode.label}模式 · 点击进入开发者终端`"
        :aria-label="`当前为${mode.label}模式，点击进入开发者终端`"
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
        :disabled="kid.enabled || dev.enabled"
        :title="
          kid.enabled
            ? '儿童模式已锁定浅色主题'
            : dev.enabled
              ? '开发者模式已锁定深色主题'
              : theme.toggleTitle
        "
        :aria-label="
          kid.enabled
            ? '儿童模式已锁定浅色主题'
            : dev.enabled
              ? '开发者模式已锁定深色主题'
              : theme.toggleTitle
        "
        @click="!kid.enabled && !dev.enabled && theme.toggle()"
      >
        {{ theme.toggleIcon }}
      </button>
      <!-- 重置当前工作区：界面状态重叠错乱时强制刷新（V8.0） -->
      <button
        class="icon-btn reset"
        title="重置当前工作区 / 刷新界面（界面状态重叠错乱时点击）"
        aria-label="重置当前工作区"
        @click="resetWorkspace"
      >
        ⟳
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
.brand-sub { font-size: var(--fs-12); font-weight: 600; letter-spacing: 0.5px; color: var(--text-muted); white-space: nowrap; }
.tag {
  font-size: 16px;
  font-weight: 800;
  letter-spacing: 0.5px;
  line-height: 1.2;
  background: linear-gradient(135deg, #ff8fb5, var(--accent) 55%, var(--accent));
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
  flex-shrink: 0; font-size: var(--fs-12); line-height: 1; padding: 5px 10px;
  border: 1px solid var(--border-color); border-radius: 999px;
  color: var(--text-muted); background: transparent;
  white-space: nowrap; user-select: none; cursor: pointer;
  transition: color 0.2s ease, border-color 0.2s ease, background 0.2s ease;
}
.mode-chip:hover {
  color: var(--text-main);
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
/* 总控徽标：金色胶囊，busy 时呼吸脉冲 */
.orch-pill {
  flex-shrink: 0; font-size: var(--fs-12); line-height: 1; padding: 5px 10px;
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
/* 重置按钮：与 ⚙ 同风格，悬停时橙色提示危险操作 */
.icon-btn.reset { font-size: 17px; }
.icon-btn.reset:hover { color: #ffb454; border-color: rgba(255, 180, 84, 0.4); background: rgba(255, 180, 84, 0.08); }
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
