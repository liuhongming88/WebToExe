<script setup lang="ts">
// 全局最高级别审批弹窗：补丁包就绪后，无论当前在哪个页面都盖在最上层。
import { computed } from "vue";
import { useEvolveStore } from "../../stores/evolve";

const evolve = useEvolveStore();
const open = computed(() => evolve.approval !== null);
const message = computed(() => evolve.approval?.message ?? "");
const brief = computed(() => evolve.approval?.session?.brief ?? "");

async function onApprove() {
  await evolve.approve();
}

async function onReject() {
  await evolve.reject();
}
</script>

<template>
  <div v-if="open" class="evolve-mask">
    <div class="evolve-modal" role="alertdialog" aria-modal="true">
      <div class="evolve-title">
        🧬 自进化升级请求
        <span class="evolve-badge">最高级别 · 需人类授权</span>
      </div>
      <div v-if="brief" class="evolve-brief">目标：{{ brief }}</div>
      <p class="evolve-body">{{ message }}</p>
      <div class="evolve-note">
        点「立即重启」后：先备份当前 <code>web-to-exe.exe → .bak</code>，再应用补丁并重启；
        若新版崩溃，启动器会自动回滚到 <code>.bak</code> 安全版本。
      </div>
      <div class="evolve-actions">
        <button class="btn evolve-cancel" :disabled="evolve.busy" @click="onReject">暂不</button>
        <button class="btn evolve-go" :disabled="evolve.busy" @click="onApprove">
          {{ evolve.busy ? "处理中…" : "🚀 立即重启并应用" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.evolve-mask {
  position: fixed;
  inset: 0;
  z-index: 400;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.62);
}
.evolve-modal {
  width: min(620px, calc(90vw / var(--ui-scale, 1)));
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--bg-panel);
  border: 1px solid var(--accent);
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6), 0 0 0 4px rgba(77, 107, 254, 0.12);
  animation: wte-pop-in 0.2s cubic-bezier(0.22, 1, 0.36, 1) both;
}
.evolve-title {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-main);
}
.evolve-badge {
  font-size: var(--fs-12);
  font-weight: 600;
  color: #fff;
  background: var(--accent);
  padding: 2px 8px;
  border-radius: 999px;
}
.evolve-brief {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.6;
}
.evolve-body {
  margin: 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--text-main);
}
.evolve-note {
  font-size: var(--fs-12);
  line-height: 1.6;
  color: var(--text-muted);
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 10px 12px;
}
.evolve-note code {
  font-family: Consolas, monospace;
  color: var(--accent);
}
.evolve-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.evolve-cancel {
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--border-color);
}
.evolve-go {
  background: var(--accent);
  color: #fff;
  border: 1px solid transparent;
}
.btn {
  padding: 8px 16px;
  border-radius: 7px;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
