<script setup lang="ts">
/**
 * 思考折叠条（深空指挥舱 · 时间脊柱上的「思考」节点）。
 *
 * 模型的 reasoning 默认折成一条：不看就不占地方，想看点一下展开。
 * 展开状态由父组件持有（DevTerminal 的 expandedReasons），这里只负责外观，
 * 这样「哪些思考被展开」在流式追加、行列表重排时不会丢。
 */
defineProps<{
  /** 是否展开 */
  open: boolean;
  /** 思考字数：折叠时显示在标题旁，让人知道里面有多少货 */
  chars?: number;
}>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <div class="think" :class="{ open }">
    <button
      type="button"
      class="think-head"
      :title="open ? '点击收起思考' : '点击展开思考'"
      :aria-expanded="open"
      @click="emit('toggle')"
    >
      <svg class="think-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18h6M10 21h4" />
        <path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1.1 2.1h4.8c.1-.9.5-1.6 1.1-2.1A6 6 0 0 0 12 3z" />
      </svg>
      <span class="think-label">思考</span>
      <span v-if="!open && chars" class="think-len">{{ chars }} 字</span>
      <svg class="think-caret" :class="{ open }" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
    <pre v-if="open" class="think-text"><slot /></pre>
  </div>
</template>

<style scoped>
.think {
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: var(--ink-1);
  transition: border-color var(--dur) ease, background var(--dur) ease;
}
.think.open { border-color: color-mix(in srgb, var(--c-gold) 35%, transparent); background: var(--surface-1); }
.think-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  height: 32px; padding: 0 10px;
  border: none; background: transparent; cursor: pointer; user-select: none;
  font-family: var(--font-mono); text-align: left;
}
.think-ico { flex-shrink: 0; color: var(--t3); }
.think.open .think-ico, .think-head:hover .think-ico { color: var(--c-gold); }
.think-label { font-size: 12px; color: var(--t2); }
.think-head:hover .think-label, .think.open .think-label { color: var(--t1); }
.think-len { font-size: 12px; color: var(--t3); font-variant-numeric: tabular-nums; }
.think-caret { margin-left: auto; color: var(--t3); transition: transform var(--dur) ease; }
.think-caret.open { transform: rotate(90deg); }
.think-text {
  margin: 0; padding: 2px 12px 10px 32px;
  font-family: var(--font-mono); font-size: 13px; line-height: 1.65;
  color: var(--t2); white-space: pre-wrap; word-break: break-word;
}
</style>
