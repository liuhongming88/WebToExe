<!-- L7 安全红线 · 红色冻结弹窗（防线四·人工终极接管）：
     后端连续拦截 REDLINE_STRIKE_LIMIT(3) 次时 emit security://redline；
     本组件弹出全屏红色警告「AI 可能失控或陷入死循环，已强行冻结」，
     并立即中止当前任务（abort_task）冻结 AI 代理链路。
     人类点击【我接管了】→ security_reset_strikes 复位计数，解除冻结。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../../api/invoke";
import { useWebchatStore } from "../../stores/webchat";

interface RedlinePayload {
  strikes?: number;
  kind?: string;
  message?: string;
}

/** 是否已冻结（红色警告弹出中） */
const frozen = ref(false);
/** 最近一次拦截信息 */
const info = ref<RedlinePayload>({});
const busy = ref(false);
let unlisten: UnlistenFn | null = null;

const webchat = useWebchatStore();
// 红线冻结是全屏告警：必须收起右栏原生网页，否则被 HWND 压住，用户看不到接管入口
watch(frozen, (v) => void webchat.setOverlay(v), { immediate: true });

onMounted(async () => {
  unlisten = await listen<RedlinePayload>("security://redline", (event) => {
    info.value = event?.payload ?? {};
    frozen.value = true;
    // 强行冻结：立即中止当前任务（AI 代理链路）
    void api.abortTask().catch(() => {});
  });
});
onBeforeUnmount(() => {
  unlisten?.();
  unlisten = null;
});

/** 人类接管：复位后端计数，解除冻结 */
async function takeOver() {
  if (busy.value) return;
  busy.value = true;
  try {
    await api.securityResetStrikes();
  } catch {
    /* 复位失败不阻塞解除（本地已解除） */
  } finally {
    busy.value = false;
    frozen.value = false;
    info.value = {};
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="frozen" class="rl-mask" role="alertdialog" aria-modal="true" aria-label="安全红线·AI 冻结">
      <div class="rl-card">
        <div class="rl-head">
          <span class="rl-icon" aria-hidden="true">🚨</span>
          <div class="rl-title">安全红线 · AI 已强行冻结</div>
        </div>
        <div class="rl-body">
          <div class="rl-banner">{{ info.message || "AI 可能失控或陷入死循环，已强行冻结" }}</div>
          <div class="rl-detail">
            <p>平台的安全机制已连续拦截 <b>{{ info.strikes ?? 3 }}</b> 次高危操作
              <template v-if="info.kind">（{{ info.kind }}）</template>，
              判定 AI 可能失控或陷入死循环。</p>
            <ul>
              <li>当前任务已<b>强行中止</b>，AI 代理链路已冻结，不会再执行任何动作。</li>
              <li>这是一条<b>不可饶恕红线</b>：涉及资金支付 / 公网发布 / 改系统环境变量 / 删除大量文件等操作，AI 无权自动执行。</li>
              <li>请人工检查 AI 的意图来源（是否有 Prompt Injection / 幻觉循环），再决定是否放行。</li>
            </ul>
          </div>
        </div>
        <div class="rl-foot">
          <button class="rl-btn" :disabled="busy" @click="takeOver">
            {{ busy ? "处理中…" : "我接管了，解除冻结" }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.rl-mask {
  position: fixed; inset: 0; z-index: 3600;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(40, 6, 8, 0.78);
  backdrop-filter: blur(4px);
  animation: rlFade 0.18s ease;
}
@keyframes rlFade { from { opacity: 0; } to { opacity: 1; } }
.rl-card {
  width: min(560px, calc(94vw / var(--ui-scale, 1)));
  max-height: calc(88vh / var(--ui-scale, 1)); overflow: auto;
  padding: 22px 24px 18px;
  border-radius: 16px;
  border: 2px solid #ff3b30;
  border-top: 5px solid #ff3b30;
  background: #1a0d0e;
  box-shadow: 0 0 0 6px rgba(255, 59, 48, 0.22), 0 28px 70px rgba(0, 0, 0, 0.7);
  animation: rlPop 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes rlPop { from { transform: scale(0.92) translateY(8px); opacity: 0; } to { transform: none; opacity: 1; } }
:global(:root[data-theme="light"] .rl-card) { background: #fff; }

.rl-head { display: flex; align-items: center; gap: 10px; }
.rl-icon { font-size: 26px; line-height: 1.2; }
.rl-title { font-size: 16px; font-weight: 800; color: #ff5c53; letter-spacing: 0.3px; }

.rl-body { margin-top: 14px; }
.rl-banner {
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(255, 59, 48, 0.14);
  border: 1px solid rgba(255, 59, 48, 0.5);
  color: #ffb3ae;
  font-size: 14px; font-weight: 700; line-height: 1.5;
}
.rl-detail { margin-top: 12px; font-size: var(--fs-13); line-height: 1.7; color: #f0b9b4; }
.rl-detail b { color: #ff6b61; }
.rl-detail ul { margin: 8px 0 0; padding-left: 18px; }
.rl-detail li { margin: 4px 0; }

.rl-foot { display: flex; justify-content: flex-end; margin-top: 18px; }
.rl-btn {
  padding: 9px 22px; border-radius: 9px;
  font-size: 13px; font-weight: 700; cursor: pointer;
  border: 1px solid #ff3b30; background: #ff3b30; color: #fff;
  transition: filter 0.15s, opacity 0.15s;
}
.rl-btn:hover:not(:disabled) { filter: brightness(1.12); }
.rl-btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
