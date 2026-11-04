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
/** 左右栏是否是被儿童模式自动折叠的（退出时据此恢复，避免抢走用户的手动折叠） */
const kidAutoCollapsed = ref(false);

// 进入儿童模式自动折叠左右栏，退出时恢复；immediate 保证冷启动即儿童模式也生效
watch(
  () => kid.enabled,
  (on, was) => {
    if (on) {
      leftCollapsed.value = true;
      if (!webchat.collapsed) {
        kidAutoCollapsed.value = true;
        // 同步置位（不走异步 toggle），保证 CSS 立刻收起、右栏宽度归零
        webchat.collapsed = true;
        void webchat.applyVisibility(); // 原生 Webview 立刻隐藏（未挂载时内部忽略）
      }
      return;
    }
    if (was === undefined) return; // 冷启动就是工作模式，不动用户选择
    leftCollapsed.value = false;
    if (kidAutoCollapsed.value) {
      kidAutoCollapsed.value = false;
      webchat.collapsed = false;
      void webchat.applyVisibility();
      void webchat.updateBounds();
    }
  },
  { immediate: true },
);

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
.left.collapsed { width: 34px; min-width: 34px; }
.left-body { flex: 1; display: flex; flex-direction: column; min-width: 0; overflow: hidden; }

/* 左栏折叠拉手：常驻在栏内最左侧，折叠后只剩这一条 34px 细线 */
.col-hamburger {
  width: 26px; flex-shrink: 0; align-self: stretch;
  display: flex; align-items: center; justify-content: center;
  background: var(--bg-panel); border: none;
  border-right: 1px solid var(--border-color);
  color: var(--accent); cursor: pointer;
  font-size: 12px; font-weight: 700; letter-spacing: 1px;
  transition: background 0.15s;
}
.col-hamburger:hover { background: var(--bg-elevated); color: #fff; }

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
.right.collapsed { width: 0; min-width: 0; flex: 0 0 0; border-right: none; }
/* 儿童模式：右栏整体从布局中移除（组件仍挂载，Webview 后台静默运行） */
.main-content.kid-mode .right { display: none; }
.main-content.kid-mode .kid-center { border-right: none; }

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
