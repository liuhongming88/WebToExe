<!-- L7 防线二 · 任务级 Budget Cap（挂起 + 人类确认，HITL）：
     后端任务 Token 达上限时 emit security://budget-cap；
     本组件弹出琥珀色弹窗「老板，该任务已消耗 X Token，是否继续？」，
     任务线程已挂起等待拍板：
       · 【继续】→ security_budget_cap_resolve(true) → 后端上调 Token 上限放行；
       · 【停止】→ security_budget_cap_resolve(false) → 任务终止（安全默认）。
     这是【可协商】资源红线（区别于 RedlineAlert 的不可饶恕红色红线）：
     AI 烧到预算线时没有权力自己加码，必须人类点头。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../../api/invoke";
import { useWebchatStore } from "../../stores/webchat";

interface CapPayload {
  usedTokens?: number;
  cap?: number;
  hint?: string;
}

/** 是否等待人类拍板 */
const waiting = ref(false);
const info = ref<CapPayload>({});
const busy = ref(false);
let unlisten: UnlistenFn | null = null;

const webchat = useWebchatStore();
// 预算拍板弹窗必须盖住右栏原生网页：打开时收起 Webview，否则会被原生层压住
watch(waiting, (v) => void webchat.setOverlay(v));

onMounted(async () => {
  unlisten = await listen<CapPayload>("security://budget-cap", (event) => {
    info.value = event?.payload ?? {};
    waiting.value = true;
  });
});
onBeforeUnmount(() => {
  unlisten?.();
  unlisten = null;
});

/** 人类拍板：approved=true 继续（后端上调上限），false 停止 */
async function decide(approved: boolean) {
  if (busy.value) return;
  busy.value = true;
  try {
    await api.securityBudgetCapResolve(approved);
  } catch {
    /* 拍板失败不阻塞本地解除（超时后后端按「停止」处理） */
  } finally {
    busy.value = false;
    waiting.value = false;
    info.value = {};
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="waiting" class="bc-mask" role="alertdialog" aria-modal="true" aria-label="任务 Token 预算已用尽">
      <div class="bc-card">
        <div class="bc-head">
          <span class="bc-icon" aria-hidden="true">⛔</span>
          <div class="bc-title">任务 Token 预算已用尽</div>
        </div>
        <div class="bc-body">
          <div class="bc-banner">{{ info.hint || `老板，该任务已消耗 ${info.cap ?? 100000} Token，是否继续？` }}</div>
          <div class="bc-detail">
            <p>该任务累计消耗约 <b>{{ (info.usedTokens ?? info.cap ?? 100000).toLocaleString() }}</b> Token，
              已达到当前预算上限 <b>{{ (info.cap ?? 100000).toLocaleString() }}</b>，任务已<b>挂起</b>等待您拍板。</p>
            <ul>
              <li>这是一条<b>可协商</b>的资源红线：AI 烧到预算线时<b>没有权力自己加码</b>，必须人类点头。</li>
              <li>点【继续】→ 上调上限（+10 万 Token）后任务恢复；若再次达上限会再次挂起询问。</li>
              <li>点【停止】或 <b>5 分钟</b>不拍板 → 任务终止（不烧钱是安全默认）。</li>
            </ul>
          </div>
        </div>
        <div class="bc-foot">
          <button class="bc-btn stop" :disabled="busy" @click="decide(false)">
            {{ busy ? "处理中…" : "停止任务" }}
          </button>
          <button class="bc-btn go" :disabled="busy" @click="decide(true)">
            {{ busy ? "处理中…" : "继续（追加 10 万 Token）" }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.bc-mask {
  position: fixed; inset: 0; z-index: 3500;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(20, 14, 2, 0.72);
  backdrop-filter: blur(4px);
  animation: bcFade 0.18s ease;
}
@keyframes bcFade { from { opacity: 0; } to { opacity: 1; } }
.bc-card {
  width: min(520px, calc(94vw / var(--ui-scale, 1)));
  max-height: calc(88vh / var(--ui-scale, 1)); overflow: auto;
  padding: 22px 24px 18px;
  border-radius: 16px;
  border: 2px solid #f5a623;
  border-top: 5px solid #f5a623;
  background: #1a1408;
  box-shadow: 0 0 0 6px rgba(245, 166, 35, 0.2), 0 28px 70px rgba(0, 0, 0, 0.7);
  animation: bcPop 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes bcPop { from { transform: scale(0.92) translateY(8px); opacity: 0; } to { transform: none; opacity: 1; } }
:global(:root[data-theme="light"] .bc-card) { background: #fff; }

.bc-head { display: flex; align-items: center; gap: 10px; }
.bc-icon { font-size: 24px; line-height: 1.2; }
.bc-title { font-size: 16px; font-weight: 800; color: #f7b84b; letter-spacing: 0.3px; }

.bc-body { margin-top: 14px; }
.bc-banner {
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(245, 166, 35, 0.14);
  border: 1px solid rgba(245, 166, 35, 0.5);
  color: #f7d48a;
  font-size: 14px; font-weight: 700; line-height: 1.5;
}
.bc-detail { margin-top: 12px; font-size: var(--fs-13); line-height: 1.7; color: #e8d5a8; }
.bc-detail b { color: #f7b84b; }
.bc-detail ul { margin: 8px 0 0; padding-left: 18px; }
.bc-detail li { margin: 4px 0; }

.bc-foot { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
.bc-btn {
  padding: 9px 20px; border-radius: 9px;
  font-size: 13px; font-weight: 700; cursor: pointer;
  transition: filter 0.15s, opacity 0.15s;
}
.bc-btn:hover:not(:disabled) { filter: brightness(1.1); }
.bc-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.bc-btn.stop { border: 1px solid #6b6b6b; background: #2a2a2a; color: #ddd; }
.bc-btn.go { border: 1px solid #f5a623; background: #f5a623; color: #1a1408; }
:global(:root[data-theme="light"] .bc-btn.stop) { background: #eee; color: #333; }
</style>
