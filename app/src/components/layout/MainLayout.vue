<script setup lang="ts">
import Header from "./Header.vue";
import ConsolePanel from "../chat/ConsolePanel.vue";
import CodePreview from "../code/CodePreview.vue";
import RightPanel from "../workbench/RightPanel.vue";
import QtEnvModal from "../workbench/QtEnvModal.vue";
import EnvGuideModal from "../workbench/EnvGuideModal.vue";
</script>

<template>
  <div class="layout">
    <Header />
    <div class="main-content">
      <section class="left">
        <ConsolePanel />
      </section>
      <section class="center">
        <CodePreview />
      </section>
      <section class="right">
        <RightPanel />
      </section>
    </div>
    <QtEnvModal />
    <EnvGuideModal />
  </div>
</template>

<style scoped>
.layout { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
.main-content { flex: 1; display: flex; min-height: 0; }
.left {
  width: 340px; flex-shrink: 0; display: flex; flex-direction: column;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
}
.center {
  flex: 1; display: flex; flex-direction: column; min-width: 0;
  border-right: 1px solid var(--border-color); background: var(--bg-base);
}
.right { width: 36%; min-width: 420px; flex-shrink: 0; display: flex; flex-direction: column; }
</style>
