<script setup lang="ts">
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

const kid = useKidmodeStore();
</script>

<template>
  <div class="layout">
    <Header />
    <div class="main-content">
      <!-- 工作区：首启引导蒙层只盖这里，右侧网页必须露出供用户登录 -->
      <div class="work-zone">
        <!-- 👦 儿童模式：隐藏执行日志与代码预览，只留大输入框主页 + 右侧 AI 网页 -->
        <template v-if="kid.enabled">
          <section class="kid-center">
            <KidHome />
          </section>
        </template>
        <template v-else>
          <section class="left">
            <ConsolePanel />
          </section>
          <section class="center">
            <CodePreview />
          </section>
        </template>
        <OnboardingOverlay />
      </div>
      <section class="right">
        <RightPanel />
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
.left {
  width: 340px; flex-shrink: 0; display: flex; flex-direction: column;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
}
.center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
}
/* 儿童模式：主页占满中左全部空间 */
.kid-center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color);
}
.right { width: 36%; min-width: 420px; flex-shrink: 0; display: flex; flex-direction: column; }
</style>
