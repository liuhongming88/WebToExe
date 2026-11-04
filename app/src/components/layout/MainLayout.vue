<script setup lang="ts">
import { ref, watch } from "vue";
import Header from "./Header.vue";
import ConsolePanel from "../chat/ConsolePanel.vue";
import CodePreview from "../code/CodePreview.vue";
import RightPanel from "../workbench/RightPanel.vue";
import QtEnvModal from "../workbench/QtEnvModal.vue";
import EnvGuideModal from "../workbench/EnvGuideModal.vue";
import AndroidEnvModal from "../workbench/AndroidEnvModal.vue";
import KidHome from "../kid/KidHome.vue";
import OnboardingOverlay from "../common/OnboardingOverlay.vue";
import ToastHost from "../common/ToastHost.vue";
import { useKidmodeStore } from "../../stores/kidmode";
import { useThemeStore } from "../../stores/theme";
import { useWebchatStore } from "../../stores/webchat";

const kid = useKidmodeStore();
const webchat = useWebchatStore();
const theme = useThemeStore();
const leftCollapsed = ref(false);

// 进入儿童模式自动折叠左右栏，退出时恢复
watch(() => kid.enabled, (on) => {
  if (on) {
    leftCollapsed.value = true;
    if (!webchat.collapsed) void webchat.toggleCollapse();
  }
});

// 主题 / 儿童模式 / Webview 挂载状态 任一变化 → 重新向 Webview 注入主题 CSS
const syncWebTheme = () => {
  void webchat.applyWebTheme(theme.isDark, kid.enabled);
};
watch(
  () => [theme.mode, kid.enabled, webchat.mounted] as const,
  () => syncWebTheme(),
  { immediate: true },
);
</script>

<template>
  <div class="layout">
    <Header />
    <div
      class="main-content"
      :class="{
        'right-collapsed': webchat.collapsed,
        'left-collapsed': leftCollapsed,
        'kid-mode': kid.enabled,
      }"
    >
      <!-- 工作区：首启引导蒙层只盖这里，右侧网页必须露出供用户登录 -->
      <div class="work-zone">
        <!-- 👦 儿童模式：隐藏执行日志与代码预览，只留大输入框主页 + 右侧 AI 网页 -->
        <template v-if="kid.enabled">
          <section class="kid-center">
            <KidHome />
          </section>
        </template>
        <template v-else>
          <section class="left" :class="{ collapsed: leftCollapsed }">
            <button
              class="col-hamburger"
              :title="leftCollapsed ? '展开日志面板' : '折叠日志面板'"
              @click="leftCollapsed = !leftCollapsed"
            >
              {{ leftCollapsed ? '▶' : '◀' }}
            </button>
            <div v-show="!leftCollapsed" class="left-body">
              <ConsolePanel />
            </div>
          </section>
          <section class="center">
            <CodePreview />
          </section>
        </template>
        <OnboardingOverlay />
      </div>
      <section class="right" :class="{ collapsed: webchat.collapsed }">
        <!-- 折叠时在边缘显示一个展开拉手 -->
        <button
          v-if="webchat.collapsed && !kid.enabled"
          class="rail-handle"
          title="展开右侧 AI 网页"
          @click="void webchat.toggleCollapse()"
        >
          ◀
        </button>
        <RightPanel v-show="!webchat.collapsed" />
      </section>
    </div>
    <QtEnvModal />
    <EnvGuideModal />
    <AndroidEnvModal />
    <ToastHost />
  </div>
</template>

<style scoped>
.layout { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
.main-content { flex: 1; display: flex; min-height: 0; }
/* 工作区容器：引导蒙层的定位锚点 */
.work-zone { flex: 1; display: flex; min-width: 0; position: relative; }

/* ========== 左栏（日志） ========== */
.left {
  width: 340px; flex-shrink: 0; display: flex; flex-direction: row;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
  transition: width 0.22s ease, min-width 0.22s ease;
  overflow: hidden;
}
.left.collapsed { width: 42px; min-width: 42px; }
.left-body { flex: 1; display: flex; flex-direction: column; min-width: 0; overflow: hidden; }

/* 左栏折叠拉手 */
.col-hamburger {
  width: 28px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--bg-elevated); border: none;
  border-right: 1px solid var(--border-color);
  color: var(--text-muted); cursor: pointer;
  font-size: 11px; letter-spacing: 1px;
  transition: background 0.15s;
}
.col-hamburger:hover { background: var(--bg-panel); color: var(--text-main); }

/* ========== 中栏（代码） ========== */
.center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
}
/* 儿童模式：主页占满中左全部空间 */
.kid-center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color);
}

/* ========== 右栏（AI 网页） ========== */
.right {
  width: 36%; min-width: 420px; flex-shrink: 0;
  display: flex; flex-direction: column;
  transition: width 0.22s ease, min-width 0.22s ease;
  overflow: hidden; position: relative;
}
.right.collapsed { width: 0; min-width: 0; border-right: none; }

/* 右栏折叠后的展开拉手 */
.rail-handle {
  position: absolute; right: 0; top: 50%;
  width: 24px; height: 72px; transform: translateY(-50%);
  display: flex; align-items: center; justify-content: center;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-right: none; border-radius: 6px 0 0 6px;
  color: var(--text-muted); cursor: pointer;
  font-size: 12px;
  z-index: 10;
}
.rail-handle:hover { background: var(--bg-panel); color: var(--accent); }
</style>
