<script setup lang="ts">
/**
 * 思考折叠条（IDE 对话流）。
 *
 * 用户口径：像 IDE 一样，思考过程默认收起成一条安静的灰字；
 * 正在思考时自动展开、带呼吸点，结束后自动折叠，想看再点开。
 * 展开状态仍由父组件持有（DevTerminal 的 expandedReasons），
 * 这样流式追加、行列表重排时「哪些思考被展开」不会丢。
 */
defineProps<{
  /** 是否展开 */
  open: boolean;
  /** 思考字数：折叠时显示在标题旁 */
  chars?: number;
  /** 正在流式思考：显示呼吸点，标题改「正在思考」 */
  live?: boolean;
}>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <div class="think" :class="{ open, live }">
    <button
      type="button"
      class="think-head"
      :title="open ? '收起思考过程' : '展开思考过程'"
      :aria-expanded="open"
      @click="emit('toggle')"
    >
      <span class="think-ico" aria-hidden="true">
        <svg v-if="!live" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 18h6M10 21h4" />
          <path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1.1 2.1h4.8c.1-.9.5-1.6 1.1-2.1A6 6 0 0 0 12 3z" />
        </svg>
        <span v-else class="think-spin" />
      </span>
      <span class="think-label">{{ live ? "正在思考" : "已深度思考" }}</span>
      <span v-if="live" class="think-dots" aria-hidden="true"><i /><i /><i /></span>
      <span v-else-if="chars" class="think-len">{{ chars }} 字</span>
      <svg class="think-caret" :class="{ open }" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
    <pre v-if="open" class="think-text"><slot /></pre>
  </div>
</template>

<style scoped>
/* 收起态：一行安静的灰字，不包底板 */
.think { border: none; border-radius: 0; background: transparent; }
.think-head {
  display: flex; align-items: center; gap: 7px; width: 100%;
  height: 28px; padding: 0;
  border: none; background: transparent; cursor: pointer; user-select: none;
  font-family: var(--chat-sans, var(--font-sans)); text-align: left;
}
.think-ico { flex-shrink: 0; display: inline-flex; color: var(--t3); }
.think.live .think-ico { color: var(--accent); }
.think-label { font-size: 12.5px; color: var(--t2); }
.think.live .think-label { color: var(--t1); }
.think-head:hover .think-label { color: var(--t1); }
.think-len { font-size: 11.5px; color: var(--t3); font-variant-numeric: tabular-nums; }
.think-caret { margin-left: auto; color: var(--t3); transition: transform var(--dur) ease; }
.think-caret.open { transform: rotate(90deg); }
/* 正在思考：呼吸点 */
.think-dots { display: inline-flex; gap: 3px; }
.think-dots i {
  width: 3px; height: 3px; border-radius: 50%;
  background: var(--accent); opacity: 0.3;
  animation: think-blink 1.1s infinite;
}
.think-dots i:nth-child(2) { animation-delay: 0.15s; }
.think-dots i:nth-child(3) { animation-delay: 0.3s; }
.think-spin {
  width: 10px; height: 10px; border-radius: 50%;
  border: 1.5px solid color-mix(in srgb, var(--accent) 30%, transparent);
  border-top-color: var(--accent);
  animation: think-spin 0.9s linear infinite;
}
/* 展开的思考内容：细左边线 + 灰字，不加底色 */
.think-text {
  margin: 2px 0 4px; padding: 4px 0 6px 11px;
  border-left: 1px solid var(--line-strong);
  font-family: var(--chat-sans, var(--font-sans)); font-size: 12.5px; line-height: 1.75;
  color: var(--t2); white-space: pre-wrap; word-break: break-word;
}
@keyframes think-blink {
  0%, 100% { opacity: 0.25; transform: translateY(0); }
  50% { opacity: 1; transform: translateY(-1px); }
}
@keyframes think-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .think-dots i, .think-spin { animation: none; }
}
</style>
